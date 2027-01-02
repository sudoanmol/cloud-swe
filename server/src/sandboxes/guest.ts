// The calls inside a sandbox that sandbox-exec answers through the tunnels to cloud sandboxes (tunnels/host/tunnels.go).

import { Buffer } from 'node:buffer';

import { z } from 'zod';

import { timeoutSignal } from '../lib/concurrency.ts';
import { logCallFailed } from '../lib/errors.ts';
import {
  checkFileSize,
  FileContent,
  FileError,
  fileLimit,
  type HostHeaders,
  RemoteFileInfo,
  type SandboxApi,
  startHeard,
  statusError,
} from './provider.ts';
import type { WorkspaceProvider } from './store.ts';

// As large as the Docker double's, for the same callers.
const ExecResult = z.strictObject({ exitCode: z.int(), stdout: z.string().max(4_194_304) });

const Refused = z.object({ error: z.string() });

/** What an answer of the server's own calls its error. One of what is in front of it has none. */
export const errorName = async (response: Pick<Response, 'json'>) =>
  Refused.safeParse(await response.json().catch(() => null)).data?.error;

export const query = (values: Record<string, string>) => new URLSearchParams(values).toString();

export type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';
type GuestCall = { path: string } | { command: string; timeoutMs?: number } | { headers: HostHeaders };

/** Sends a call about one sandbox. `route` is what follows the sandbox's ID. */
type Send = (method: Method, route: string, signal: AbortSignal, body?: GuestCall | Uint8Array) => Promise<Response>;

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

const fileRoute = (path: string, limit: number) => `/file?${query({ path, maxBytes: String(limit) })}`;

/** Turns an answer that isn't one into an error, and logs what the agent can do nothing about. */
export const checked =
  (provider: WorkspaceProvider, sandboxId: string, send: Send): Send =>
  async (method, route, signal, body) => {
    // The query has a file's name in it.
    const failed = (status: number) =>
      logCallFailed(provider, { sandbox: sandboxId, call: route.split('?')[0], status });

    const response = await send(method, route, signal, body).catch((error) => {
      // Whoever stopped waiting for it knows; a time limit is a failure.
      if (!signal.aborted || (signal.reason instanceof Error && signal.reason.name === 'TimeoutError')) failed(0);
      throw error;
    });

    if (response.status === 404 || response.status === 410) throw statusError(404);
    if (response.status === 413) throw new FileError('invalid', 'It is too large');
    // A file that can't be read or written is an answer for the agent, and so is a full disk in its sandbox.
    if (!response.ok && response.status !== 400 && response.status !== 507) failed(response.status);
    if (!response.ok) throw statusError(response.status);

    return response;
  };

/** What the server does inside a sandbox, but for its headers, which don't live in there. `request` is `checked`. */
export function guestApi(request: Send): Omit<SandboxApi, 'setHeaders' | 'hasHeaders' | 'connect'> {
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
    write: async (path, text, signal, maxBytes) => {
      const limit = fileLimit(maxBytes);
      checkFileSize(Buffer.byteLength(text), limit);
      await request('PUT', fileRoute(path, limit), signal, typeof text === 'string' ? Buffer.from(text) : text);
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
      const response = await request('POST', '/exec', timeoutSignal(timeoutMs + 5000), { command, timeoutMs });

      return ExecResult.parse(await response.json());
    },
  };
}
