/**
 * Path: server/src/workspaces/docker.ts
 * Used by: server/src/sandbox/remote.ts, server/src/workspaces/index.ts.
 * Purpose: The Docker test backend: its sandbox service's lifecycle and file and command routes; clients never see these.
 */

import { Buffer } from 'node:buffer';

import { WorkspaceId } from '@cloud-swe/protocol';
import { CommandDispatched, FileBytes, FileContent, FileWritten, RemoteFileInfo } from '@cloud-swe/protocol/tools';
import { FileError } from '@earendil-works/pi-durable/env';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { isRefusal, WorkspaceError } from './errors.ts';
import { boundedBytes, type HostHeaders, type ListedSandbox, type SandboxApi, statusError } from './provider.ts';

export const DockerWorkspaceInfo = z.strictObject({
  provider: z.literal('docker'),
  id: WorkspaceId,
  state: z.enum(['running', 'starting', 'stopped']),
  root: z.string().regex(/^\/workspace\/[0-9a-f-]{36}$/),
});

// Large enough for a changes read, which reads back at most 3 MB of Git's answer, file records and patches together.
export const DockerExecResult = z.strictObject({ exitCode: z.int(), stdout: z.string().max(4_194_304) });

// Like E2B's metadata, the double keeps which installation created a workspace; one made without it carries none.
export const DockerCreate = z.strictObject({ installationId: z.string().optional() });

export const DockerListed = z
  .array(z.strictObject({ id: WorkspaceId, installationId: z.string(), startedAt: z.number() }))
  .max(10_000);

type DockerEnv = Pick<Env, 'DOCKER_SANDBOX_URL' | 'DOCKER_SANDBOX_TOKEN'>;

type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';

type Body =
  | { ttlSeconds: number }
  | { installationId: string }
  | { path: string; content?: string }
  | { command: string; timeoutMs?: number }
  | { headers: HostHeaders };

async function dockerFetch(
  env: DockerEnv,
  method: Method,
  path: string,
  signal: AbortSignal,
  body?: Body,
): Promise<Response> {
  if (!env.DOCKER_SANDBOX_URL || !env.DOCKER_SANDBOX_TOKEN) throw new WorkspaceError({ reason: 'configuration' });

  return fetch(new URL(path, env.DOCKER_SANDBOX_URL), {
    method,
    headers: { Authorization: `Bearer ${env.DOCKER_SANDBOX_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

async function workspaceRequest(
  env: DockerEnv,
  method: Method,
  sandboxId: string,
  signal: AbortSignal,
  route = '',
  body?: Body,
) {
  const parsedId = WorkspaceId.safeParse(sandboxId);

  if (!parsedId.success) throw new WorkspaceError({ reason: 'invalid_response' });
  const id = parsedId.data;
  const response = await dockerFetch(env, method, `/workspaces/${id}${route}`, signal, body);

  // The test double answers 404 for a deleted sandbox.
  if (response.status === 404) return 'gone' as const;

  if (!response.ok) throw new WorkspaceError({ reason: isRefusal(response.status) ? 'refused' : 'unavailable' });

  const parsed = DockerWorkspaceInfo.safeParse(await response.json());

  if (!parsed.success || parsed.data.id !== id) throw new WorkspaceError({ reason: 'invalid_response' });

  return parsed.data.state;
}

// The Docker test double names each workspace directory by its app workspace ID.
export async function createDockerWorkspace(
  env: DockerEnv,
  workspaceId: string,
  installationId: string,
  signal: AbortSignal,
): Promise<string> {
  await workspaceRequest(env, 'PUT', workspaceId, signal, '', { installationId });

  return workspaceId;
}

/** The double's workspaces created by this installation, filtered by the service as E2B filters by metadata. */
export async function listDockerWorkspaces(
  env: DockerEnv,
  installationId: string,
  signal: AbortSignal,
): Promise<ListedSandbox[]> {
  const response = await dockerFetch(
    env,
    'GET',
    `/workspaces?installationId=${encodeURIComponent(installationId)}`,
    signal,
  );

  if (!response.ok) throw new WorkspaceError({ reason: 'unavailable' });

  return (await boundedJson(response, DockerListed)).map(({ id, ...listed }) => ({ sandboxId: id, ...listed }));
}

export async function inspectDockerWorkspace(env: DockerEnv, sandboxId: string, signal: AbortSignal) {
  const state = await workspaceRequest(env, 'GET', sandboxId, signal);

  return state === 'gone' ? 'deleted' : state;
}

const setDeadline =
  (route: '/ttl' | '/resume') => async (env: DockerEnv, sandboxId: string, ttlSeconds: number, signal: AbortSignal) => {
    if ((await workspaceRequest(env, 'POST', sandboxId, signal, route, { ttlSeconds })) === 'gone')
      throw new WorkspaceError({ reason: 'expired' });
  };

export const renewDockerWorkspace = setDeadline('/ttl');

export const resumeDockerWorkspace = setDeadline('/resume');

export async function deleteDockerWorkspace(env: DockerEnv, sandboxId: string, signal: AbortSignal) {
  await workspaceRequest(env, 'DELETE', sandboxId, signal);
}

// Room for the largest command output as JSON, where escaping can double it (a NUL becomes six bytes).
const RESPONSE_BYTES = 8_000_000;

// The Docker double returns JSON bounded by size, which each operation validates with its own schema.
async function boundedJson<Value>(response: Response, schema: z.ZodType<Value>): Promise<Value> {
  if (!response.body) throw new Error('Sandbox response missing');

  return schema.parse(JSON.parse((await boundedBytes(response.body, RESPONSE_BYTES)).toString()));
}

export function dockerSandbox(env: DockerEnv, sandboxId: string): SandboxApi {
  async function request<Value>(schema: z.ZodType<Value>, route: string, signal: AbortSignal, body?: Body) {
    const response = await dockerFetch(env, body ? 'POST' : 'GET', `/workspaces/${sandboxId}${route}`, signal, body);

    if (!response.ok) throw statusError(response.status);

    return boundedJson(response, schema);
  }

  const query = (route: string, path: string) => route + '?path=' + encodeURIComponent(path);

  return {
    readText: async (path, signal) => (await request(FileContent, query('/file', path), signal)).content,
    readBytes: async (path, signal) => {
      const { content } = await request(FileBytes, query('/bytes', path), signal);
      const bytes = Buffer.from(content, 'base64');

      if (bytes.toString('base64') !== content) throw new FileError('invalid', 'Invalid or oversized sandbox file');

      return bytes;
    },
    write: async (path, content, signal) => {
      await request(FileWritten, '/file', signal, { path, content });
    },
    mkdir: async (path, signal) => {
      await request(FileWritten, '/directory', signal, { path });
    },
    info: async (path, signal) => request(RemoteFileInfo, query('/info', path), signal),
    dispatch: async (command, signal) => {
      await request(CommandDispatched, '/commands', signal, { command });
    },
    exec: async (command, timeoutMs, signal) => request(DockerExecResult, '/exec', signal, { command, timeoutMs }),
    setHeaders: async (headers, signal) => {
      await request(FileWritten, '/headers', signal, { headers });
    },
  };
}
