/**
 * Path: server/src/sandbox/sync.ts
 * Used by: server/src/git/{clone,tools}.ts, server/src/sandbox/{background,commands}.ts, server/src/sessions/{keep-alive,sandbox-reads}.ts.
 * Purpose: Brings the sandbox in line with the session's environment before each fresh agent command: the env file the supervisor reads, and the headers the sandbox's provider adds outside it, which carry the network secrets and the GitHub App's token. Makes no sandbox call when nothing changed.
 */

import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { z } from 'zod';

import { credentialsStub } from '../env.ts';
import { GITHUB_TOKEN_MARGIN_MS } from '../github.ts';
import { sha256 } from '../ids.ts';
import { readRepos } from '../repos.ts';
import { quote } from '../shell.ts';
import { type KvReader, oneAtATime } from '../storage.ts';
import { requireSession } from '../thread-store.ts';
import type { HostHeaders } from '../workspaces/provider.ts';
import { type ToolHost, toolWorkspace } from './host.ts';
import { platformPath, runRemoteCommand, sandboxRoot, setRemoteHeaders, writeRemoteFile } from './remote.ts';

const KEY = 'sandboxSync';

const Hash = z.string().regex(/^[0-9a-f]{64}$/);

// What was last applied to which sandbox; a replaced one has another workspace ID, so it is synced afresh. `github` is
// whose installation token the headers carry, never the token: null when the App is installed nowhere.
const SandboxSync = z.strictObject({
  workspaceId: z.uuid(),
  root: z.string(),
  envFile: Hash,
  secrets: Hash,
  github: z
    .strictObject({
      baseOwner: z.string().nullable(),
      account: z.string().nullable(),
      expiresAt: z.number(),
      askAgainAt: z.number(),
    })
    .optional(),
});

type SandboxSync = z.infer<typeof SandboxSync>;

type GitHubState = NonNullable<SandboxSync['github']>;

/** What `GH_TOKEN` holds in a sandbox, so `gh` counts as signed in. Not a secret: the real token replaces it outside. */
const GITHUB_PLACEHOLDER = 'cloudswe_ph_GH_TOKEN';

/**
 * How soon to look again when the headers act for another account than the base repository's owner, so installing the
 * App on that owner's account takes effect in a session that is already open.
 */
const OTHER_ACCOUNT_MS = 60_000;

const GITHUB_URL = /^https:\/\/github\.com\/([^/]+)\//;

const ownerOf = (url: string) => GITHUB_URL.exec(url)?.[1]?.toLowerCase() ?? null;

// Regenerable: an unreadable row counts as none, and the sandbox is synced again.
const readSync = async (storage: KvReader) => SandboxSync.safeParse(await storage.get(KEY)).data;

const appConfigured = ({ env }: Pick<ToolHost, 'env'>) =>
  Boolean(env.GITHUB_APP_CLIENT_ID && env.GITHUB_APP_PRIVATE_KEY);

/**
 * Git and the API take the same `Basic` credential, so two entries cover github.com and every host under it, gists and
 * uploads included. A sandbox can have headers for ten hosts, which leaves ENVIRONMENT_LIMITS.hosts.
 */
function githubHeaders(token: string, api: boolean): HostHeaders {
  const headers = { Authorization: `Basic ${btoa(`x-access-token:${token}`)}` };

  return api ? { 'github.com': headers, '*.github.com': headers } : { 'github.com': headers };
}

async function writeEnvFile(host: ToolHost, workspace: WorkspaceRecord, path: string, content: string) {
  // The content goes through the files API, which E2B doesn't log; the command's text holds only paths.
  await writeRemoteFile(host.env, workspace, path + '.next', content, AbortSignal.timeout(10_000));
  const [next, current] = [quote(path + '.next'), quote(path)];

  const { exitCode } = await runRemoteCommand(
    host.env,
    workspace,
    `chmod 600 ${next} && mv -f ${next} ${current}`,
    30_000,
  );

  if (exitCode !== 0) throw new Error('The env file could not be put in place');
}

/** Whom the sandbox acts for on GitHub from now on, and the headers for it. Undefined when GitHub couldn't be asked. */
async function askGitHub(
  host: ToolHost,
  baseOwner: string | null,
  ownToken: boolean,
  api: ToolExecutionApi | undefined,
): Promise<{ headers: HostHeaders; github: GitHubState } | undefined> {
  try {
    const access = await credentialsStub(host.env).githubAccess(baseOwner);
    const askSoon = Date.now() + OTHER_ACCOUNT_MS;

    if (!access) return { headers: {}, github: { baseOwner, account: null, expiresAt: 0, askAgainAt: askSoon } };
    const { account, token, expiresAt } = access;
    const askAgainAt = baseOwner === null || account === baseOwner ? expiresAt - GITHUB_TOKEN_MARGIN_MS : askSoon;

    return { headers: githubHeaders(token, !ownToken), github: { baseOwner, account, expiresAt, askAgainAt } };
  } catch {
    api?.diagnostic({
      severity: 'warn',
      code: 'github_unavailable',
      message: "GitHub couldn't be reached to renew this session's access; git and gh may fail",
    });

    return undefined;
  }
}

const sameToken = (a: GitHubState, b: GitHubState | undefined) =>
  a.account === b?.account && a.expiresAt === b.expiresAt;

/** The headers' part of a sync, when a secret changed or the GitHub token is due. Returns whose token they now carry. */
async function syncHeaders(
  host: ToolHost,
  workspace: WorkspaceRecord,
  { environment, ownToken, secretsChanged }: { environment: string | null; ownToken: boolean; secretsChanged: boolean },
  github: GitHubState | undefined,
  api: ToolExecutionApi | undefined,
): Promise<GitHubState | undefined> {
  const baseOwner = ownerOf((await readRepos(host.storage)).find((repo) => repo.base)?.url ?? '');
  const app = appConfigured(host);
  const due = app && (github?.baseOwner !== baseOwner || Date.now() >= github.askAgainAt);

  if (!secretsChanged && !due) return github;

  const [asked, secretHeaders] = await Promise.all([
    app ? askGitHub(host, baseOwner, ownToken, api) : undefined,
    environment ? credentialsStub(host.env).networkHeaders(environment) : {},
  ]);

  if (!secretsChanged && (!asked || sameToken(asked.github, github))) return asked?.github ?? github;
  // Without GitHub's answer the network secrets still go in, and the next command asks it again.
  await setRemoteHeaders(host.env, workspace, { ...asked?.headers, ...secretHeaders });

  return asked?.github;
}

async function apply(
  host: ToolHost,
  workspace: WorkspaceRecord,
  known: SandboxSync | undefined,
  api: ToolExecutionApi | undefined,
): Promise<SandboxSync | undefined> {
  const { environment } = await requireSession(host.storage);

  const { variables, placeholders, revision } = environment
    ? await credentialsStub(host.env).sandboxView(environment)
    : { variables: {}, placeholders: {}, revision: '' };

  // A GitHub token of the user's own wins. A header would replace it, so the API hosts then get none.
  const ownToken = 'GH_TOKEN' in variables || 'GITHUB_TOKEN' in variables;
  const app = appConfigured(host);
  const values = { ...(app && !ownToken && { GH_TOKEN: GITHUB_PLACEHOLDER }), ...variables, ...placeholders };

  // A sandbox that never had anything to hold needs no empty file.
  if (!known && !app && Object.keys(values).length === 0) return undefined;

  const content = JSON.stringify(Object.fromEntries(Object.entries(values).toSorted(([a], [b]) => a.localeCompare(b))));
  const root = known?.root ?? (await sandboxRoot(host.env, workspace));
  const [envFile, secrets] = await Promise.all([sha256(content), sha256(JSON.stringify({ revision, ownToken }))]);
  const change = { environment, ownToken, secretsChanged: secrets !== known?.secrets };

  const headers = syncHeaders(host, workspace, change, known?.github, api);

  const file =
    envFile === known?.envFile
      ? Promise.resolve()
      : writeEnvFile(host, workspace, platformPath(root, 'env.json'), content);

  // Both end before the next sync starts, also when one fails: a slow one could otherwise put an older key back.
  await Promise.allSettled([headers, file]);
  await file;

  return { workspaceId: workspace.id, root, envFile, secrets, github: await headers };
}

async function syncOnce(host: ToolHost, workspace: WorkspaceRecord, api: ToolExecutionApi | undefined) {
  const stored = await readSync(host.storage);
  let applied = stored?.workspaceId === workspace.id ? stored : undefined;

  try {
    const next = await apply(host, workspace, applied, api);

    if (next && JSON.stringify(next) !== JSON.stringify(applied)) await host.storage.put(KEY, SandboxSync.parse(next));
    applied = next;
  } catch {
    // Normal work never waits on this: the command runs anyway, and the next fresh command tries again.
    api?.diagnostic({
      severity: 'warn',
      code: 'environment_stale',
      message: "The session's environment could not be applied; this command may see older values",
    });
  }

  return applied && platformPath(applied.root, 'env.json');
}

// Parallel commands in one session apply one change once: each waits for the one before, then finds it applied.
const syncInTurn = oneAtATime();

/**
 * Run just before a fresh command's dispatch, with its `api` for warnings. Returns the env file path for its supervisor,
 * if the sandbox has one.
 */
export const syncSandbox = (host: ToolHost, workspace: WorkspaceRecord, api?: ToolExecutionApi) =>
  syncInTurn(host.storage, () => syncOnce(host, workspace, api));

/**
 * From each keep-alive tick and after a client read wakes the sandbox: syncs a sandbox that was synced before, with no
 * command starting. A long-running command, or a process that was paused past the GitHub token's hour, then keeps a live
 * token, and a network secret the user deleted or replaced stops being sent. A failure is retried next time, and every
 * fresh command syncs first anyway.
 */
export async function resyncSandbox(host: ToolHost): Promise<void> {
  const applied = await readSync(host.storage);
  const { workspace } = await requireSession(host.storage);

  if (applied?.workspaceId !== workspace.id) return;

  try {
    await syncSandbox(host, await toolWorkspace(host));
  } catch {
    // A stopped sandbox has no binding; the next tick or command tries again.
  }
}

/**
 * Why a GitHub repository may be out of reach, for a clone that failed: a sandbox acts for one account at a time, and
 * GitHub answers "not found" for a private repository of any other. Undefined when `url` belongs to that account.
 */
export async function otherAccountNote(storage: KvReader, url: string): Promise<string | undefined> {
  const owner = ownerOf(url);
  const github = (await readSync(storage))?.github;

  if (!owner || !github || github.account === owner) return undefined;

  if (!github.account)
    return "The GitHub App isn't installed on any account, so only public repositories can be cloned.";

  return `This session acts on GitHub for ${github.account}, so it reaches every public repository but only ${github.account}'s private ones. If ${url} is private, it needs a session of its own, started from that repository, with the GitHub App installed on ${owner}. Tell the user.`;
}
