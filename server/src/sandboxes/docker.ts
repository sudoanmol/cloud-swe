// The client of the Docker test double (server/test/support/sandbox.ts), which stands in for the real providers in `bun run test`.

import { Buffer } from 'node:buffer';

import { WorkspaceId } from '@cloud-swe/protocol';
import { z } from 'zod';

import { timeoutSignal } from '../lib/concurrency.ts';
import { isRefusal, WorkspaceError } from './errors.ts';
import { errorName } from './guest.ts';
import {
  checkFileSize,
  FileContent,
  fileLimit,
  type HostHeaders,
  type Provider,
  type ProviderKeys,
  RemoteFileInfo,
  type SandboxApi,
  startHeard,
  statusError,
} from './provider.ts';

export const DockerWorkspaceInfo = z.strictObject({ state: z.enum(['running', 'starting', 'stopped']) });

// Large enough for a changes read, which reads back at most 3 MB of Git's answer, file records and patches together.
export const DockerExecResult = z.strictObject({ exitCode: z.int(), stdout: z.string().max(4_194_304) });

// The double keeps which installation created a workspace; one made without it carries none.
export const DockerCreate = z.strictObject({ installationId: z.string().optional(), chat: z.string().optional() });

export const DockerListed = z.array(
  z.strictObject({ sandboxId: WorkspaceId, installationId: z.string(), startedAt: z.number() }),
);

type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';

type Body =
  | { ttlSeconds: number }
  | { installationId: string; chat?: string }
  | { path: string; content?: string; base64?: true }
  | { command: string; timeoutMs?: number; heard?: true }
  | { headers: HostHeaders };

async function send(env: ProviderKeys, method: Method, path: string, signal: AbortSignal, body?: Body) {
  if (!env.DOCKER_SANDBOX_URL || !env.DOCKER_SANDBOX_TOKEN) throw new WorkspaceError('configuration');

  return fetch(new URL(path, env.DOCKER_SANDBOX_URL), {
    method,
    headers: { Authorization: `Bearer ${env.DOCKER_SANDBOX_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

/** Asks about one workspace or changes it, and returns its state. */
async function workspaceState(
  env: ProviderKeys,
  method: Method,
  sandboxId: string,
  signal: AbortSignal,
  route = '',
  body?: Body,
) {
  if (!WorkspaceId.safeParse(sandboxId).success) throw new WorkspaceError('invalid_response');
  const response = await send(env, method, `/workspaces/${sandboxId}${route}`, signal, body);

  if (response.status === 404 || response.status === 410) {
    if (method === 'PUT' && response.status === 410) throw new WorkspaceError('expired');

    return 'deleted' as const;
  }
  if (response.status === 503 && (await errorName(response)) === 'no_memory') throw new WorkspaceError('no_memory');

  if (!response.ok) throw new WorkspaceError(isRefusal(response.status) ? 'refused' : 'unavailable');

  return DockerWorkspaceInfo.parse(await response.json()).state;
}

const setDeadline =
  (route: '/ttl' | '/resume'): Provider['renew'] =>
  async (env, sandboxId, ttlSeconds, signal) => {
    if ((await workspaceState(env, 'POST', sandboxId, signal, route, { ttlSeconds })) === 'deleted')
      throw new WorkspaceError('expired');
  };

function open(env: ProviderKeys, sandboxId: string): SandboxApi {
  async function request(route: string, signal: AbortSignal, body?: Body) {
    const response = await send(env, body ? 'POST' : 'GET', `/workspaces/${sandboxId}${route}`, signal, body);

    if (!response.ok) throw statusError(response.status);

    return response;
  }

  const get = (route: string, path: string, signal: AbortSignal) =>
    request(`${route}?path=${encodeURIComponent(path)}`, signal);

  return {
    readText: async (path, signal) => FileContent.parse(await (await get('/file', path, signal)).json()).content,
    readBytes: async (path, signal, maxBytes) => {
      const route = `/bytes?path=${encodeURIComponent(path)}&maxBytes=${fileLimit(maxBytes)}`;

      return new Uint8Array(await (await request(route, signal)).arrayBuffer());
    },
    write: async (path, content, signal, maxBytes) => {
      checkFileSize(Buffer.byteLength(content), fileLimit(maxBytes));
      // JSON holds only text, so bytes go as base64.
      const body =
        typeof content === 'string'
          ? { path, content }
          : { path, content: Buffer.from(content).toString('base64'), base64: true as const };

      await request('/file', signal, body);
    },
    mkdir: async (path, signal) => {
      await request('/directory', signal, { path });
    },
    info: async (path, signal) => RemoteFileInfo.parse(await (await get('/info', path, signal)).json()),
    dispatch: async (command, signal, listener) => {
      if (!listener) return void (await request('/commands', signal, { command }));

      const response = await startHeard(signal, listener, (until) =>
        request('/commands', until, { command, heard: true }),
      );

      void response.text().then(listener.ended, listener.ended);
    },
    exec: async (command, timeoutMs) => {
      const response = await request('/exec', timeoutSignal(timeoutMs + 5000), { command, timeoutMs });

      return DockerExecResult.parse(await response.json());
    },
    setHeaders: async (headers) => {
      await request('/headers', timeoutSignal(10_000), { headers });
    },
  };
}

export const docker: Provider = {
  policy: {
    recordsDir: '/tmp',
    timeouts: { copy: '2 minutes', resume: '30 seconds' },
    keepDays: 7,
    idleSeconds: () => 600,
    activeFloorIdle: false,
    copyDropsEphemeral: false,
    room: (env) => ({
      waitMs: env.ROOM_WAIT_MS,
      silentMs: env.ROOM_SILENT_MS,
      pauses: false,
      restMs: 0,
    }),
  },
  async recover(env, { workspaceId }, signal) {
    try {
      return (await workspaceState(env, 'GET', workspaceId, signal)) === 'deleted' ? null : workspaceId;
    } catch (error) {
      if (error instanceof WorkspaceError && error.reason === 'expired') return null;
      throw error;
    }
  },
  // It names each workspace directory by its app workspace ID.
  async create(env, { workspaceId, sessionId }, { installationId }, signal) {
    await workspaceState(env, 'PUT', workspaceId, signal, '', { installationId, chat: sessionId });

    return workspaceId;
  },
  async list(env, installationId, signal) {
    const path = `/workspaces?installationId=${encodeURIComponent(installationId)}`;
    const response = await send(env, 'GET', path, signal);

    if (!response.ok) throw new WorkspaceError('unavailable');

    return DockerListed.parse(await response.json());
  },
  inspect: (env, sandboxId, signal) => workspaceState(env, 'GET', sandboxId, signal),
  renew: setDeadline('/ttl'),
  resume: setDeadline('/resume'),
  async sleep(env, sandboxId, signal) {
    await workspaceState(env, 'POST', sandboxId, signal, '/stop');
  },
  delete: remove,
  open,
  async copy(env, { from, to, chat, installationId }, signal) {
    if ((await workspaceState(env, 'GET', to, signal)) !== 'deleted') return to;
    await workspaceState(env, 'PUT', to, signal, '', { installationId, chat });
    const { exitCode } = await open(env, to).exec(`cp -a ../${from}/. .`, 60_000);

    if (exitCode !== 0) throw new WorkspaceError('unavailable');

    return to;
  },
  deleteCopy: remove,
};

async function remove(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
  await workspaceState(env, 'DELETE', sandboxId, signal);
}
