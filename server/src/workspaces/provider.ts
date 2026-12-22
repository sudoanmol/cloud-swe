/**
 * Path: server/src/workspaces/provider.ts
 * Used by: server/src/environments.ts, server/src/sandbox/{remote,sync}.ts, server/src/workspaces/{docker,e2b,index}.ts.
 * Purpose: The file and command interface each sandbox provider implements, and the helpers the providers share.
 */

import { Buffer } from 'node:buffer';

import type { RemoteFileInfo } from '@cloud-swe/protocol/tools';
import { FileError } from '@earendil-works/pi-durable/env';

type ExecResult = { exitCode: number; stdout: string };

/** A sandbox as its provider lists it. `installationId` is the installation that created it, if it carries one. */
export type ListedSandbox = { sandboxId: string; installationId: string | undefined; startedAt: number };

/**
 * Headers by host, set on every HTTPS request a sandbox sends there and replacing what the request carried. The host is
 * exact, or `*.` and a domain for every name under it; an exact one wins.
 */
export type HostHeaders = Record<string, Record<string, string>>;

export interface SandboxApi {
  readText(path: string, signal: AbortSignal): Promise<string>;
  readBytes(path: string, signal: AbortSignal): Promise<Uint8Array>;
  write(path: string, content: string, signal: AbortSignal): Promise<void>;
  mkdir(path: string, signal: AbortSignal): Promise<void>;
  info(path: string, signal: AbortSignal): Promise<ReturnType<typeof RemoteFileInfo.parse>>;
  dispatch(command: string, signal: AbortSignal): Promise<void>;
  exec(command: string, timeoutMs: number, signal: AbortSignal): Promise<ExecResult>;
  /** Replaces every host's headers at once. They live at the provider, so nothing in the sandbox can read them. */
  setHeaders(headers: HostHeaders, signal: AbortSignal): Promise<void>;
}

export async function boundedBytes(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) return Buffer.concat(chunks);
      size += chunk.value.byteLength;

      if (size > limit) throw new Error('Sandbox response too large');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
}

// Upstream bodies are never surfaced: only the status decides the code.
export function statusError(status: number) {
  if (status === 404) return new FileError('not_found', 'Sandbox request failed');

  return new FileError(status === 400 ? 'invalid' : 'unknown', 'Sandbox request failed');
}
