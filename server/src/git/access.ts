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
import type { KvReader, KvTransactions } from '../storage.ts';
import { readSession, requireSession } from '../thread-store.ts';
import { readRepos } from './repos.ts';

const TTL_MS = 60 * 60 * 1000;

const REFRESH_MARGIN_MS = 20 * 60 * 1000;

const KEY = 'gitAccess';

// A regenerable capability: an unreadable row counts as none and is replaced.
async function readAccess(storage: KvReader) {
  return GitAccess.safeParse(await storage.get(KEY)).data;
}

/** The stored tokens, only when they were written into the sandbox `workspaceId`. */
async function accessFor(storage: KvReader, workspaceId: string) {
  const access = await readAccess(storage);

  return access?.workspaceId === workspaceId ? access : undefined;
}

/**
 * Changes the tokens of the sandbox `workspaceId` in one transaction, so two rotations at once each change the row the
 * other left. Anything awaited outside storage, such as a hash, is done before this is called.
 */
async function changeTokens(
  storage: KvTransactions,
  workspaceId: string,
  change: (tokens: GitAccess['tokens']) => GitAccess['tokens'],
): Promise<void> {
  await storage.transaction(async (tx) => {
    const tokens = change((await accessFor(tx, workspaceId))?.tokens ?? []);

    if (tokens.length === 0) await tx.delete(KEY);
    else await tx.put(KEY, GitAccess.parse({ workspaceId, tokens }));
  });
}

/**
 * Stages a new token for the sandbox `workspaceId`, valid at once and not yet its installed one. Every older token of
 * that sandbox lasts until its own expiry, for Git commands already running (a clone can outlive several rotations);
 * only the newest GIT_TOKEN_LIMIT are kept. A replaced sandbox's tokens are dropped.
 */
export async function stageToken(storage: KvTransactions, workspaceId: string, token: string): Promise<void> {
  const staged = { hash: await sha256(token), expiresAt: Date.now() + TTL_MS, installed: false };

  await changeTokens(storage, workspaceId, (tokens) =>
    [...tokens.filter((known) => known.expiresAt > Date.now()), staged].slice(-GIT_TOKEN_LIMIT),
  );
}

/** Records that the sandbox's git config holds `token`. */
export async function confirmToken(storage: KvTransactions, workspaceId: string, token: string): Promise<void> {
  const hash = await sha256(token);

  await changeTokens(storage, workspaceId, (tokens) =>
    tokens.map((known) => (known.hash === hash ? { ...known, installed: true } : known)),
  );
}

/** Drops a token whose config write failed, and no other: a rotation that succeeded meanwhile keeps its own. */
async function revokeToken(storage: KvTransactions, workspaceId: string, token: string): Promise<void> {
  const hash = await sha256(token);

  await changeTokens(storage, workspaceId, (tokens) => tokens.filter((known) => known.hash !== hash));
}

/**
 * Whether the sandbox `workspaceId` needs a new token: its config holds none, or the newest it holds is close enough to
 * expiry that a long Git command could outlive it. A token staged by a rotation that never finished doesn't count.
 */
export async function tokenExpiring(storage: KvReader, workspaceId: string): Promise<boolean> {
  const newest = (await accessFor(storage, workspaceId))?.tokens.findLast((known) => known.installed);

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

/**
 * Mints a new token and writes the sandbox git config. The hash is stored before the write, so a Git command that reads
 * the new config is never refused, and the token counts as the sandbox's own only after the write is known to have
 * landed: a restart in between leaves a token `tokenExpiring` ignores, so the next refresh rotates again.
 */
async function rotate(host: ToolHost, workspace: WorkspaceRecord, root: string): Promise<void> {
  const url = publicUrl(host.env);

  if (!url) throw new Error('PUBLIC_URL is not configured');
  const token = randomToken();
  await stageToken(host.storage, workspace.id, token);

  try {
    await writeRemoteFile(
      host.env,
      workspace,
      gitConfigPath(root),
      gitConfig(url, workspace.sessionId, token),
      AbortSignal.timeout(10_000),
    );
  } catch (error) {
    // Failed rotations must not push working tokens out of the bounded list.
    await revokeToken(host.storage, workspace.id, token).catch(() => undefined);
    throw error;
  }

  await confirmToken(host.storage, workspace.id, token);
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
