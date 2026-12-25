// The client of our own sandbox server (sandbox-host/), which runs each sandbox in a VM of its own.

import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers/promises';

import { WorkspaceId } from '@cloud-swe/protocol';
import { z } from 'zod';

import { sandboxDiskKey } from '../db/vault.ts';
import { logCallFailed, logFault } from '../lib/errors.ts';
import { quote } from '../lib/text.ts';
import { madeNothing, WorkspaceError } from './errors.ts';
import {
  checkFileSize,
  FileContent,
  FileError,
  fileLimit,
  type HostHeaders,
  type Provider,
  type ProviderKeys,
  RemoteFileInfo,
  type SandboxApi,
  startHeard,
  statusError,
} from './provider.ts';

const State = z.strictObject({ state: z.enum(['starting', 'running', 'stopped']) });
const Refused = z.object({ error: z.string() });
const Listed = z.array(z.strictObject({ sandboxId: WorkspaceId, installationId: z.string(), startedAt: z.number() }));
// As large as the Docker double's, for the same callers.
const ExecResult = z.strictObject({ exitCode: z.int(), stdout: z.string().max(4_194_304) });

const query = (values: Record<string, string>) => new URLSearchParams(values).toString();

type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';

type Json =
  | { installationId: string; chat: string; id?: string }
  | { workingSeconds: number }
  | { idleSeconds: number }
  | { path: string }
  | { command: string; timeoutMs?: number }
  | { headers: HostHeaders }
  | { key: string };

async function send(env: ProviderKeys, method: Method, path: string, signal: AbortSignal, body?: Json | Uint8Array) {
  if (!env.SANDBOX_HOST_URL || !env.SANDBOX_HOST_TOKEN) throw new WorkspaceError('configuration');
  const isFile = body instanceof Uint8Array;

  return fetch(new URL(`/v1${path}`, env.SANDBOX_HOST_URL), {
    method,
    headers: {
      Authorization: `Bearer ${env.SANDBOX_HOST_TOKEN}`,
      'Content-Type': isFile ? 'application/octet-stream' : 'application/json',
    },
    body: isFile || body === undefined ? body : JSON.stringify(body),
    signal,
    // Bun would cut a connection that is quiet for 5 minutes, as one that waits for a command's end is.
    timeout: false,
  });
}

const isGone = ({ status }: Response) => status === 404 || status === 410;

/** What an answer of the server's own calls its error. One of what is in front of it has none. */
const errorName = async (response: Response) => Refused.safeParse(await response.json().catch(() => null)).data?.error;

/**
 * One call. After a reboot the server has no key for its disk and refuses everything with 423: then it gets the key, and
 * the call goes again, which is safe even for a command because nothing was done.
 */
async function sendUnlocked(...[env, method, path, signal, body]: Parameters<typeof send>) {
  const response = await send(env, method, path, signal, body);

  if (response.status !== 423) return response;
  const key = env.SANDBOX_HOST_DISK_KEY ?? (env.MASTER_KEY && sandboxDiskKey(env.MASTER_KEY));

  if (!key) throw new WorkspaceError('configuration');
  const unlocked = await send(env, 'POST', '/unlock', signal, { key });

  if (!unlocked.ok) throw new WorkspaceError(unlocked.status === 403 ? 'configuration' : 'unavailable');

  return send(env, method, path, signal, body);
}

async function call(...request: Parameters<typeof send>) {
  const response = await sendUnlocked(...request);

  // "Gone" makes a chat give its sandbox up, so only the server's own word counts.
  if (isGone(response) && !(await errorName(response))) throw new WorkspaceError('unavailable', response.status);

  return response;
}

/**
 * Why the server didn't do it. An answer of its own names its error, and a refusal among them means that nothing was
 * made. One without a name comes from what is in front of the server, which doesn't know what the server did.
 */
async function refusal(response: Response) {
  const { status } = response;

  if (status === 401) return new WorkspaceError('configuration', status);
  const name = await errorName(response);

  if (name === 'no_memory') return new WorkspaceError('no_room');
  // 507 is no room on the disk.
  const refused = name !== undefined && ((status >= 400 && status < 500) || status === 507);

  return new WorkspaceError(refused ? 'refused' : 'unavailable', status);
}

/** Asks about one sandbox or changes it, and returns its state. */
async function state(
  env: ProviderKeys,
  method: Method,
  sandboxId: string,
  signal: AbortSignal,
  route = '',
  body?: Json,
) {
  if (!WorkspaceId.safeParse(sandboxId).success) throw new WorkspaceError('invalid_response');
  const response = await call(env, method, `/sandboxes/${sandboxId}${route}`, signal, body);

  if (isGone(response)) return 'deleted' as const;

  if (!response.ok) throw await refusal(response);

  return State.parse(await response.json()).state;
}

/** Reads until the command's first line, which says that it started, and returns what reads the rest. */
async function started({ body }: Response) {
  const reader = (body as ReadableStream<Uint8Array> | null)?.getReader();
  const decoder = new TextDecoder();
  let text = '';

  while (reader && !text.includes('\n')) {
    const { done, value } = await reader.read();

    if (done) break;
    text += decoder.decode(value, { stream: true });
  }

  if (!reader || !text.startsWith('{"started":true}\n')) throw statusError(500);

  return reader;
}

async function readToEnd(reader: Awaited<ReturnType<typeof started>>) {
  while (!(await reader.read()).done);
}

function open(env: ProviderKeys, sandboxId: string): SandboxApi {
  async function request(method: Method, route: string, signal: AbortSignal, body?: Json | Uint8Array) {
    // The query has a file's name in it.
    const failed = (status: number) => logCallFailed('vm', { sandbox: sandboxId, call: route.split('?')[0], status });

    const response = await call(env, method, `/sandboxes/${sandboxId}${route}`, signal, body).catch((error) => {
      // Whoever stopped waiting for it knows; a time limit is a failure.
      if (!signal.aborted || (signal.reason instanceof Error && signal.reason.name === 'TimeoutError')) failed(0);
      throw error;
    });

    if (isGone(response)) throw statusError(404);
    if (response.status === 413) throw new FileError('invalid', 'It is too large');
    // A file that can't be read or written is an answer for the agent, and so is a full disk in its sandbox.
    if (!response.ok && response.status !== 400 && response.status !== 507) failed(response.status);
    if (!response.ok) throw statusError(response.status);

    return response;
  }

  const fileRoute = (path: string, limit: number) => `/file?${query({ path, maxBytes: String(limit) })}`;

  async function readBytes(path: string, signal: AbortSignal, maxBytes?: number) {
    const response = await request('GET', fileRoute(path, fileLimit(maxBytes)), signal);
    const bytes = new Uint8Array(await response.arrayBuffer());

    // The file broke off on the way.
    if (bytes.byteLength !== Number(response.headers.get('Content-Length'))) throw statusError(500);

    return bytes;
  }

  return {
    readText: async (path, signal) =>
      FileContent.parse({ content: Buffer.from(await readBytes(path, signal)).toString() }).content,
    readBytes,
    write: async (path, content, signal, maxBytes) => {
      const limit = fileLimit(maxBytes);
      checkFileSize(Buffer.byteLength(content), limit);
      await request('PUT', fileRoute(path, limit), signal, Buffer.from(content));
    },
    mkdir: async (path, signal) => {
      await request('POST', '/directory', signal, { path });
    },
    info: async (path, signal) =>
      RemoteFileInfo.parse(await (await request('GET', `/info?${query({ path })}`, signal)).json()),
    dispatch: async (command, signal, listener) => {
      const start = async (until: AbortSignal) => started(await request('POST', '/commands', until, { command }));

      if (!listener) return (await start(signal)).cancel();
      const reader = await startHeard(signal, listener, start);

      void readToEnd(reader).then(listener.ended, listener.ended);
    },
    exec: async (command, timeoutMs) => {
      const response = await request('POST', '/exec', AbortSignal.timeout(timeoutMs + 5000), { command, timeoutMs });

      return ExecResult.parse(await response.json());
    },
    setHeaders: async (headers) => {
      await request('PUT', '/headers', AbortSignal.timeout(10_000), { headers });
    },
  };
}

export const vm: Provider = {
  // The sandbox's ID is the workspace's own, so creating it again finds the one an earlier try made.
  recover: async () => null,
  async create(env, { workspaceId, sessionId }, installationId, signal) {
    // An ID is never used twice: one whose sandbox was deleted meanwhile gets no other.
    if ((await state(env, 'PUT', workspaceId, signal, '', { installationId, chat: sessionId })) === 'deleted')
      throw new WorkspaceError('expired');

    return workspaceId;
  },
  async list(env, installationId, signal) {
    const response = await call(env, 'GET', `/sandboxes?${query({ installationId })}`, signal);

    if (!response.ok) throw new WorkspaceError('unavailable', response.status);

    return Listed.parse(await response.json());
  },
  inspect: (env, sandboxId, signal) => state(env, 'GET', sandboxId, signal),
  async renew(env, sandboxId, ttlSeconds, signal) {
    if ((await state(env, 'POST', sandboxId, signal, '/renew', { idleSeconds: ttlSeconds })) === 'deleted')
      throw new WorkspaceError('expired');
  },
  async resume(env, sandboxId, ttlSeconds, signal) {
    if ((await state(env, 'POST', sandboxId, signal, '/resume', { workingSeconds: ttlSeconds })) === 'deleted')
      throw new WorkspaceError('expired');
  },
  async delete(env, sandboxId, signal) {
    const response = await call(env, 'DELETE', `/sandboxes/${sandboxId}`, signal);

    if (!response.ok && !isGone(response)) throw await refusal(response);
  },
  open,
};

/**
 * Leaves a repository at its last commit, whatever Git was in the middle of. Files that Git ignores stay: installed
 * packages are what makes a copy worth having.
 */
const resetRepository = [
  'cd -- "$repository" && git_dir=$(git rev-parse --absolute-git-dir) || exit 1',
  // In a linked worktree the branches are in the folder of the main one.
  'find "$git_dir" "$(git rev-parse --path-format=absolute --git-common-dir)" -name "*.lock" -type f -delete',
  '[ ! -d "$git_dir/rebase-merge" ] || git rebase --abort || git rebase --quit || exit 1',
  '[ ! -d "$git_dir/rebase-apply" ] || git rebase --abort || git am --abort || exit 1',
  'git cherry-pick --quit; git revert --quit',
  '[ ! -e "$git_dir/BISECT_START" ] || { git reset -q --hard && git bisect reset; } || exit 1',
  'git reset -q --hard && git clean -fdq',
].join('\n');

/**
 * Makes a sandbox with the files of another one, which must be awake, and with nothing of what runs there. Uncommitted
 * work in the repositories, given by path, stays behind. One that can't be made whole is deleted, which uses up its ID;
 * after a refusal the same ID can be asked for again.
 */
export async function copySandbox(
  env: ProviderKeys,
  {
    from,
    to,
    installationId,
    chat,
    repositories,
  }: { from: string; to: string; installationId: string; chat: string; repositories: string[] },
  signal: AbortSignal,
) {
  const discard = () =>
    vm
      .delete(env, to, AbortSignal.timeout(30_000))
      .catch((error) => logFault('A failed copy was not deleted', error, { chat, sandbox: to }));

  let copied = await state(env, 'POST', from, signal, '/copies', { id: to, installationId, chat }).catch(
    async (error) => {
      // Without an answer it may have been made.
      if (!madeNothing(error)) await discard();
      throw error;
    },
  );

  if (copied === 'deleted') throw new WorkspaceError('expired');

  try {
    while (copied === 'starting') {
      await setTimeout(500, undefined, { signal });
      copied = await state(env, 'GET', to, signal);
    }

    if (copied !== 'running') throw new WorkspaceError('unavailable');

    for (const repository of repositories) {
      const { exitCode } = await open(env, to).exec(`repository=${quote(repository)}\n${resetRepository}`, 60_000);

      if (exitCode !== 0) throw new WorkspaceError('unavailable');
    }
  } catch (error) {
    await discard();
    throw error;
  }
}
