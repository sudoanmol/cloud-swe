import { z } from 'zod';

import { GITHUB_TOKEN_MARGIN_MS } from '../account/github.ts';
import { encode } from '../db/state.ts';
import type { Diagnostic } from '../harness/entries.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { oneAtATime, timeoutSignal } from '../lib/concurrency.ts';
import { logFault } from '../lib/errors.ts';
import { sha256 } from '../lib/ids.ts';
import { quote } from '../lib/text.ts';
import { inspectWorkspace, openSandbox, platformPath, type Sandbox } from '../sandboxes/index.ts';
import type { HostHeaders } from '../sandboxes/provider.ts';
import { isGone, readWorkspace } from '../sandboxes/store.ts';
import { networkHeaders, sandboxView } from './environments.ts';

/** What the keys of a session's sandbox come from. */
type KeysHost = Pick<ToolHost, 'env' | 'store' | 'credentials'>;

type Warn = (diagnostic: Diagnostic) => void;

const Hash = z.string().regex(/^[0-9a-f]{64}$/);

// In place of a hash when nobody can say what is there: a call was sent to change it and didn't succeed, or the sandbox was
// started since, whose files may be older. Never the same twice, so a sync that was under way meanwhile sees it.
const NotKnown = z.templateLiteral(['not known ', z.uuid()]);
const notKnown = (): z.infer<typeof NotKnown> => `not known ${crypto.randomUUID()}`;

// What was last applied to which sandbox; a replaced one has another workspace ID, so it is synced afresh. `github` is
// whose installation token the headers carry, never the token: null when the App is installed nowhere.
const SandboxSync = z.strictObject({
  workspaceId: z.uuid(),
  envFile: z.union([Hash, NotKnown]),
  secrets: z.union([Hash, NotKnown]),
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

/** The variables `gh` takes a token from. */
const GITHUB_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN'];

const withoutGitHubTokens = (variables: Record<string, string>) =>
  Object.fromEntries(Object.entries(variables).filter(([name]) => !GITHUB_VARIABLES.includes(name)));

/**
 * How soon to look again when the headers act for another account than the base repository's owner, so installing the
 * App on that owner's account takes effect in a session that is already open.
 */
const OTHER_ACCOUNT_MS = 60_000;
const GITHUB_URL = /^https:\/\/github\.com\/([^/]+)\//;
const ownerOf = (url: string) => GITHUB_URL.exec(url)?.[1]?.toLowerCase() ?? null;

// Regenerable: an unreadable record counts as none, and the sandbox is synced again.
const readSync = (store: SessionStore): SandboxSync | undefined =>
  SandboxSync.safeParse(JSON.parse(store.sandboxSync() ?? 'null')).data;

/**
 * Before the sandbox is started again. It may go back to an older save, so the next sync writes the env file anew. The headers are
 * held outside it and stay.
 */
export const forgetEnvFile = (store: SessionStore) =>
  store.saveSandboxSync(JSON.stringify({ ...readSync(store), envFile: notKnown() }));

const saveSync = (store: SessionStore, sync: SandboxSync) => store.saveSandboxSync(encode(SandboxSync, sync));

/**
 * Before the calls that change these. One that fails may have done its work, and what is wanted may then become again what
 * it was before, which would look as if nothing were left to do.
 */
function forget(store: SessionStore, known: SandboxSync | undefined, parts: { envFile?: boolean; secrets?: boolean }) {
  if (!known || !(parts.envFile || parts.secrets)) return;
  saveSync(store, {
    ...known,
    ...(parts.envFile && { envFile: notKnown() }),
    ...(parts.secrets && { secrets: notKnown() }),
  });
}

/** Where `gh` and other programs use GitHub's API: `uploads` takes the files of a release. */
const GITHUB_API_HOSTS = ['api.github.com', 'uploads.github.com'];

/**
 * Git and the API take the same `Basic` credential, each host by its name. A sandbox can have headers for ten hosts,
 * which leaves ENVIRONMENT_LIMITS.hosts.
 */
function githubHeaders(token: string, api: boolean): HostHeaders {
  const headers = { Authorization: `Basic ${btoa(`x-access-token:${token}`)}` };

  return Object.fromEntries(['github.com', ...(api ? GITHUB_API_HOSTS : [])].map((host) => [host, headers]));
}

export const envFilePath = async (sandbox: Sandbox) => platformPath(await sandbox.root(), 'env.json');

async function writeEnvFile(sandbox: Sandbox, path: string, content: string, first: boolean) {
  // The content goes through the files API; the command's text, which other programs can read, holds only paths. Until a sync
  // succeeded no command is told of the file, so nothing can read the first one half written.
  if (first) return sandbox.write(path, content, timeoutSignal(10_000));
  await sandbox.write(path + '.next', content, timeoutSignal(10_000));
  const [next, current] = [quote(path + '.next'), quote(path)];

  const { exitCode } = await sandbox.exec(`mv -f ${next} ${current}`, 30_000);

  if (exitCode !== 0) throw new Error('The env file could not be put in place');
}

/** Whom the sandbox acts for on GitHub from now on, and the headers for it. Undefined when GitHub couldn't be asked. */
async function askGitHub(
  host: KeysHost,
  baseOwner: string | null,
  ownToken: boolean,
  warn: Warn | undefined,
): Promise<{ headers: HostHeaders; github: GitHubState } | undefined> {
  try {
    const access = await host.credentials.githubAccess(baseOwner, host.store.mayPush());
    const askSoon = Date.now() + OTHER_ACCOUNT_MS;

    if (!access) return { headers: {}, github: { baseOwner, account: null, expiresAt: 0, askAgainAt: askSoon } };
    const { account, token, expiresAt } = access;
    const askAgainAt = baseOwner === null || account === baseOwner ? expiresAt - GITHUB_TOKEN_MARGIN_MS : askSoon;

    return { headers: githubHeaders(token, !ownToken), github: { baseOwner, account, expiresAt, askAgainAt } };
  } catch {
    warn?.({
      severity: 'warn',
      code: 'github_unavailable',
      message: "GitHub couldn't be reached to renew this session's access; git and gh may fail",
    });

    return undefined;
  }
}

const sameToken = (a: GitHubState, b: GitHubState | undefined) =>
  a.account === b?.account && a.expiresAt === b.expiresAt;

/** Whether to ask GitHub for a token, though nothing else changed. */
const isDue = ({ store }: KeysHost, github: GitHubState | undefined) =>
  github?.baseOwner !== ownerOf(store.repos().baseUrl ?? '') || Date.now() >= github.askAgainAt;

/** The headers' part of a sync, when a secret changed or the GitHub token is due. Returns whose token they now carry. */
async function syncHeaders(
  host: KeysHost,
  sandbox: Sandbox,
  { keys, ownToken, secretsChanged }: { keys: HostHeaders; ownToken: boolean; secretsChanged: boolean },
  github: GitHubState | undefined,
  warn: Warn | undefined,
): Promise<GitHubState | undefined> {
  if (!secretsChanged && !isDue(host, github)) return github;

  const asked = await askGitHub(host, ownerOf(host.store.repos().baseUrl ?? ''), ownToken, warn);

  if (!secretsChanged && (!asked || sameToken(asked.github, github))) return asked?.github ?? github;
  // Without GitHub's answer the network secrets still go in, and the next command asks it again.
  await sandbox.setHeaders({ ...asked?.headers, ...keys });

  return asked?.github;
}

/**
 * What the sandbox is to have now: its env file's content, the headers with keys, and a hash of what those come from. All
 * of one moment: a hash that is older than the keys it stands for would hide that one of them was deleted since.
 */
function wanted({ store }: Pick<ToolHost, 'store'>) {
  const { environment } = store.requireSession();

  const {
    variables: all,
    placeholders,
    revision,
  } = environment ? sandboxView(store.db, environment) : { variables: {}, placeholders: {}, revision: '' };

  // A GitHub token of the user's own wins. A header would replace it, so the API hosts then get none. A chat that may
  // not push isn't given the user's token, which could.
  const variables = store.mayPush() ? all : withoutGitHubTokens(all);
  const ownToken = GITHUB_VARIABLES.some((name) => name in variables);
  const values = { ...(!ownToken && { GH_TOKEN: GITHUB_PLACEHOLDER }), ...variables, ...placeholders };
  const content = JSON.stringify(Object.fromEntries(Object.entries(values).toSorted(([a], [b]) => a.localeCompare(b))));

  return {
    ownToken,
    content,
    keys: environment ? networkHeaders(store.db, environment) : {},
    secrets: sha256(JSON.stringify({ environment, revision, ownToken })),
  };
}

/** All headers that the chat's sandbox is to have now. */
export async function wantedHeaders(host: KeysHost): Promise<HostHeaders> {
  const { ownToken } = wanted(host);
  const asked = await askGitHub(host, ownerOf(host.store.repos().baseUrl ?? ''), ownToken, undefined);

  // Nothing is noted of these, so they can be the newest.
  return { ...asked?.headers, ...wanted(host).keys };
}

/** Whether the headers of a sandbox are gone, and only this server can bring them back. */
const lostHeaders = (sandbox: Sandbox) => sandbox.hasHeaders?.() === false;

/** What it applied, or undefined when the sandbox was started meanwhile: its files may be older again. */
async function apply(
  host: ToolHost,
  sandbox: Sandbox,
  known: SandboxSync | undefined,
  warn: Warn | undefined,
): Promise<SandboxSync | undefined> {
  const { keys, ownToken, content, secrets } = wanted(host);
  const envFile = sha256(content);
  // Lost headers are set again, as if all of them were new.
  const secretsChanged = secrets !== known?.secrets || lostHeaders(sandbox);
  const change = { keys, ownToken, secretsChanged };

  // Before the headers are on their way: nothing would catch their failure while this waits.
  const path = envFile === known?.envFile ? undefined : await envFilePath(sandbox);
  forget(host.store, known, {
    envFile: path !== undefined,
    secrets: secretsChanged || isDue(host, known?.github),
  });
  const before = host.store.sandboxSync();
  const headers = syncHeaders(host, sandbox, change, known?.github, warn);
  const file = path === undefined ? Promise.resolve() : writeEnvFile(sandbox, path, content, known === undefined);

  // Both end before the next sync starts, also when one fails: a slow one could otherwise put an older key back.
  await Promise.allSettled([headers, file]);
  await file;

  const github = await headers;

  return host.store.sandboxSync() === before ? { workspaceId: sandbox.id, envFile, secrets, github } : undefined;
}

async function syncOnce(host: ToolHost, sandbox: Sandbox, warn: Warn | undefined): Promise<string | undefined> {
  const stored = readSync(host.store);
  let applied = stored?.workspaceId === sandbox.id ? stored : undefined;

  try {
    const next = await apply(host, sandbox, applied, warn);

    if (!next) return await syncOnce(host, sandbox, warn);
    if (JSON.stringify(next) !== JSON.stringify(readSync(host.store))) saveSync(host.store, next);
    applied = next;
  } catch {
    // Normal work never waits on this: the command runs anyway, and the next fresh command tries again.
    warn?.({
      severity: 'warn',
      code: 'environment_stale',
      message: "The session's environment could not be applied; this command may see older values",
    });
  }

  return applied && envFilePath(sandbox);
}

// Parallel commands in one sandbox apply one change once: each waits for the one before, then finds it applied.
const syncInTurn = oneAtATime();

/**
 * Run just before a fresh command's dispatch; `warn` gets what its result should say. Returns the env file path for its supervisor,
 * if the sandbox has one.
 */
export const syncSandbox = (host: ToolHost, sandbox: Sandbox, warn?: Warn) =>
  syncInTurn(sandbox.id, () => syncOnce(host, sandbox, warn));

/**
 * From each keep-alive tick and after a client read wakes the sandbox: syncs a sandbox that was synced before, with no
 * command starting. A long-running command, or a process that was paused past the GitHub token's hour, then keeps a live
 * token, and a network secret the user deleted or replaced stops being sent. A failure is retried next time, and every
 * fresh command syncs first anyway.
 */
export async function resyncSandbox(host: ToolHost): Promise<void> {
  const applied = readSync(host.store);

  if (!applied || applied.workspaceId !== host.store.place()?.workspaceId) return;

  try {
    await syncSandbox(host, await toolWorkspace(host));
  } catch {
    // A stopped sandbox has no binding; the next tick or command tries again.
  }
}

/** Gives the sandbox the keys that changed since, and nothing else: the next command brings the env file. */
async function pushOnce(host: KeysHost, sandbox: Sandbox) {
  const applied = readSync(host.store);
  const { keys, ownToken, secrets } = wanted(host);

  const known = applied?.workspaceId === sandbox.id ? applied : undefined;

  if (known?.secrets === secrets && !lostHeaders(sandbox)) return;
  const change = { keys, ownToken, secretsChanged: true };
  forget(host.store, known, { secrets: true });
  const github = await syncHeaders(host, sandbox, change, known?.github, undefined);

  // Without a sync before, the headers may be there although its env file failed. The next command still has all to do.
  // Read again: the sandbox may have been started meanwhile, which says nothing of its headers, or replaced.
  const now = readSync(host.store);
  if (now?.workspaceId === sandbox.id) saveSync(host.store, { ...now, secrets, github });
}

/**
 * After a key was changed or deleted: gives it to the sandbox at once, asleep or not, so that a program that runs in it,
 * or goes on when it wakes, no longer sends the old one.
 * Returns whether to try again.
 */
export async function pushKeys(host: KeysHost): Promise<boolean> {
  const { id } = host.store.requireSession().workspace;
  const workspace = readWorkspace(host.store.db, id);

  if (!workspace || isGone(workspace)) return false;

  try {
    await syncInTurn(id, () => pushOnce(host, openSandbox(host.env, workspace)));

    return false;
  } catch (error) {
    if ((await inspectWorkspace(host.env, workspace)) === 'deleted') return false;
    logFault('Keys not pushed', error, { chat: host.store.id });

    return true;
  }
}

/**
 * Why a GitHub repository may be out of reach, for a clone that failed: a sandbox acts for one account at a time, and
 * GitHub answers "not found" for a private repository of any other. Undefined when `url` belongs to that account.
 */
export function otherAccountNote(store: SessionStore, url: string): string | undefined {
  const owner = ownerOf(url);
  const github = readSync(store)?.github;

  if (!owner || !github || github.account === owner) return undefined;

  if (!github.account)
    return "The GitHub App isn't installed on any account, so only public repositories can be cloned.";

  return `This session acts on GitHub for ${github.account}, so it reaches every public repository but only ${github.account}'s private ones. If ${url} is private, it needs a session of its own, started from that repository, with the GitHub App installed on ${owner}. Tell the user.`;
}
