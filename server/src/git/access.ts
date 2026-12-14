/**
 * Path: server/src/git/access.ts
 * Used by: server/src/git/clone.ts, server/src/sessions/{keep-alive,sandbox-reads,thread}.ts.
 * Purpose: The per-session Git capability: a random token stored only as a SHA-256 hash with a 1 h expiry, the sandbox git config that carries it, and whether a token is valid.
 */

import { GIT_TOKEN_LIMIT, GitAccess, type WorkspaceRecord } from '@cloud-swe/protocol/storage';

import { publicUrl } from '../env.ts';
import { randomToken, sha256 } from '../ids.ts';
import { sandboxCapability } from '../sandbox/egress.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { platformPath, readRemoteFile, sandboxRoot, writeRemoteFile } from '../sandbox/remote.ts';
import { type KvDeleter, type KvReader, type KvWriter, readParsed } from '../storage.ts';
import { readSession, requireSession } from '../thread-store.ts';
import { readRepos } from './repos.ts';

const TTL_MS = 60 * 60 * 1000;

const REFRESH_MARGIN_MS = 20 * 60 * 1000;

const KEY = 'gitAccess';

async function readAccess(storage: KvReader) {
  return readParsed(storage, KEY, GitAccess);
}

/** The stored tokens, only when they were written into the sandbox `workspaceId`. */
async function accessFor(storage: KvReader, workspaceId: string) {
  const access = await readAccess(storage);

  return access?.workspaceId === workspaceId ? access : undefined;
}

/**
 * Rotates the session's capability for the sandbox `workspaceId`. Every older token of that sandbox lasts until its own
 * expiry, for Git commands already running (a clone can outlive several rotations); only the newest GIT_TOKEN_LIMIT are
 * kept. A replaced sandbox's tokens are dropped.
 */
export async function storeToken(storage: KvReader & KvWriter, workspaceId: string, token: string): Promise<void> {
  const kept = (await accessFor(storage, workspaceId))?.tokens ?? [];
  const unexpired = kept.filter((known) => known.expiresAt > Date.now());
  const tokens = [...unexpired, { hash: await sha256(token), expiresAt: Date.now() + TTL_MS }].slice(-GIT_TOKEN_LIMIT);

  await storage.put(KEY, GitAccess.parse({ workspaceId, tokens }));
}

/**
 * Whether the sandbox `workspaceId` needs a new token: it has none, or its newest is close enough to expiry that a long
 * Git command could outlive it.
 */
export async function tokenExpiring(storage: KvReader, workspaceId: string): Promise<boolean> {
  const newest = (await accessFor(storage, workspaceId))?.tokens.at(-1);

  return !newest || newest.expiresAt - Date.now() < REFRESH_MARGIN_MS;
}

/** Whether `token` is an unexpired one written into the sandbox `workspaceId`. */
export async function tokenValid(storage: KvReader, workspaceId: string, token: string): Promise<boolean> {
  const access = await accessFor(storage, workspaceId);

  if (!access) return false;
  const hash = await sha256(token);

  return access.tokens.some((known) => known.expiresAt > Date.now() && known.hash === hash);
}

/** The remote helper a GitHub checkout names in `remote.origin.vcs`; `cloud-swe::<url>` uses it for a bare URL. */
export const GIT_HELPER = 'cloud-swe';

/**
 * The sandbox-side config: a remote helper, written as an alias so it needs no program installed, that sends a
 * remote's requests to this session's proxy, and the capability token for the proxy. A `url.insteadOf` rewrite would do
 * the same for Git, but `git remote -v` prints the rewritten URL, and `gh` then finds no GitHub remote.
 */
export function gitConfig(baseUrl: string, sessionId: string, token: string): string {
  const proxy = `${baseUrl}/git/${sessionId}/`;

  return [
    '[alias]',
    `\tremote-${GIT_HELPER} = "!f() { exec git remote-https \\"$1\\" \\"${proxy}\${2#https://}\\"; }; f"`,
    `[http "${proxy}"]`,
    `\textraHeader = Authorization: Bearer ${token}`,
    '',
  ].join('\n');
}

/** The Git proxy's check: a valid token of the session's current sandbox, used while that sandbox runs. */
export async function gitCapability(
  host: Pick<ToolHost, 'env' | 'storage'>,
  token: string,
): Promise<'ok' | 'unauthorized' | 'unavailable'> {
  const session = await readSession(host.storage);

  if (!session || !(await tokenValid(host.storage, session.workspace.id, token))) return 'unauthorized';

  return sandboxCapability(host.env, session.id, session.workspace.id);
}

const gitConfigPath = (root: string) => platformPath(root, 'git.config');

async function revokeToken(
  storage: KvReader & KvWriter & KvDeleter,
  workspaceId: string,
  token: string,
): Promise<void> {
  const access = await accessFor(storage, workspaceId);

  if (!access) return;
  const hash = await sha256(token);
  const tokens = access.tokens.filter((known) => known.hash !== hash);

  if (tokens.length === 0) await storage.delete(KEY);
  else await storage.put(KEY, GitAccess.parse({ workspaceId, tokens }));
}

/** Mints a new token, stores its hash before the sandbox can read it, and writes the sandbox git config. */
async function rotate(host: ToolHost, workspace: WorkspaceRecord, root: string): Promise<void> {
  const url = publicUrl(host.env);

  if (!url) throw new Error('PUBLIC_URL is not configured');
  const token = randomToken();
  // Store before writing so a concurrent Git command reading the new config never gets 401 before the hash lands.
  await storeToken(host.storage, workspace.id, token);

  try {
    await writeRemoteFile(
      host.env,
      workspace,
      gitConfigPath(root),
      gitConfig(url, workspace.sessionId, token),
      AbortSignal.timeout(10_000),
    );
  } catch (error) {
    // Drop the unwritten token so the next clone or keep-alive tick tries again instead of treating it as fresh.
    await revokeToken(host.storage, workspace.id, token).catch(() => undefined);
    throw error;
  }
}

/**
 * Before a clone: rotates only when the stored token is close to expiry or the sandbox has no config file, which a
 * replaced sandbox does not. Rotating on every clone would churn tokens for nothing. Returns the config file's path.
 */
export async function ensureGitAccess(host: ToolHost, workspace: WorkspaceRecord, root: string): Promise<string> {
  const current =
    !(await tokenExpiring(host.storage, workspace.id)) &&
    (await readRemoteFile(host.env, workspace, gitConfigPath(root), AbortSignal.timeout(5000)).then(
      () => true,
      () => false,
    ));

  if (!current) await rotate(host, workspace, root);

  return gitConfigPath(root);
}

/**
 * At message admission, from the keep-alive during a run and after a client read wakes the sandbox: rotates only with
 * repos and a token near expiry. A sandbox outage must not block messages or reads.
 */
export async function refreshGitAccessIfNeeded(host: ToolHost): Promise<void> {
  const session = await requireSession(host.storage);

  if (
    !publicUrl(host.env) ||
    (await readRepos(host.storage)).length === 0 ||
    !(await tokenExpiring(host.storage, session.workspace.id))
  )
    return;

  try {
    const workspace = await toolWorkspace(host);
    await rotate(host, workspace, await sandboxRoot(host.env, workspace));
  } catch {
    // Retried at the next admission or keep-alive tick.
  }
}
