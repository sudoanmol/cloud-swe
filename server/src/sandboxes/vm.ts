// The client of our own sandbox server (sandbox-host/), which runs each sandbox in a VM of its own.

import { WorkspaceId } from '@cloud-swe/protocol';
import { Effect } from 'effect';
import { z } from 'zod';

import { sandboxDiskKey } from '../db/vault.ts';
import { runAbortable } from '../lib/concurrency.ts';
import { WorkspaceError } from './errors.ts';
import { checked, errorName, guestApi, type Method, query } from './guest.ts';
import type { CopyRequest, HostHeaders, Provider, ProviderKeys, SandboxApi } from './provider.ts';

const State = z.strictObject({ state: z.enum(['starting', 'running', 'stopped']) });
const Listed = z.array(z.strictObject({ sandboxId: WorkspaceId, installationId: z.string(), startedAt: z.number() }));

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

  if (name === 'no_memory') return new WorkspaceError('no_memory');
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

function open(env: ProviderKeys, sandboxId: string): SandboxApi {
  const request = checked('vm', sandboxId, (method, route, signal, body) =>
    call(env, method, `/sandboxes/${sandboxId}${route}`, signal, body),
  );

  return {
    ...guestApi(request),
    setHeaders: async (headers) => {
      await request('PUT', '/headers', AbortSignal.timeout(10_000), { headers });
    },
  };
}

async function markWorking(env: ProviderKeys, sandboxId: string, ttlSeconds: number, signal: AbortSignal) {
  if ((await state(env, 'POST', sandboxId, signal, '/resume', { workingSeconds: ttlSeconds })) === 'deleted')
    throw new WorkspaceError('expired');
}

export const vm: Provider = {
  // The sandbox's ID is the workspace's own, so creating it again finds the one an earlier try made.
  recover: async () => null,
  async create(env, { workspaceId, sessionId }, { installationId }, signal) {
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
  // The server never puts one to sleep for another while it is marked. It has one call for the mark and the wake, so one
  // that fell asleep in the moment since somebody looked wakes, if the server has room.
  work: markWorking,
  resume: markWorking,
  async sleep(env, sandboxId, signal) {
    await state(env, 'POST', sandboxId, signal, '/pause');
  },
  delete: remove,
  open,
  copy,
  // The server remembers the ID, so a copy that comes late isn't made.
  deleteCopy: remove,
};

async function remove(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
  const response = await call(env, 'DELETE', `/sandboxes/${sandboxId}`, signal);

  if (!response.ok && !isGone(response)) throw await refusal(response);
}

/**
 * Makes a sandbox with every file of another one, which must be awake, and with nothing of what runs there. After a
 * refusal the same ID can be asked for again, and deleting it uses it up.
 */
async function copy(env: ProviderKeys, { from, to, installationId, chat }: CopyRequest, signal: AbortSignal) {
  let copied = await state(env, 'POST', from, signal, '/copies', { id: to, installationId, chat });

  if (copied === 'deleted') throw new WorkspaceError('expired');

  if (copied === 'starting')
    copied = await runAbortable(
      Effect.sleep('500 millis').pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => state(env, 'GET', to, signal),
            // It is being made, so no answer to this one means that there is none.
            catch: (error) =>
              new WorkspaceError('unavailable', error instanceof WorkspaceError ? error.status : undefined),
          }),
        ),
        Effect.repeat({ while: (current) => current === 'starting' }),
      ),
      signal,
    );

  if (copied !== 'running') throw new WorkspaceError('unavailable');

  return to;
}
