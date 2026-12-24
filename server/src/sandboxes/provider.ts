import { Buffer } from 'node:buffer';

import type { Session } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { Env } from '../env.ts';
import type { SessionCreation } from './store.ts';

export const RemoteFileInfo = z.strictObject({
  name: z.string(),
  path: z.string().min(1),
  kind: z.enum(['file', 'directory', 'symlink']),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
});

// Our own bound on any file written or read as bytes, so one call can't take the server's memory.
export const MAX_FILE_BYTES = 5_242_880;

export const FileContent = z.strictObject({ content: z.string().max(400_000) });

export type ProviderKeys = Pick<Env, 'DOCKER_SANDBOX_URL' | 'DOCKER_SANDBOX_TOKEN' | 'E2B_API_KEY'>;
export type ProviderEnv = ProviderKeys & Pick<Env, 'WORKSPACE_BACKEND'>;
export type WorkspaceState = Session['workspace']['state'];

/** A sandbox as its provider lists it. `installationId` is the installation that created it, if it carries one. */
export type ListedSandbox = { sandboxId: string; installationId: string | undefined; startedAt: number };

/**
 * Headers by host, set on every HTTPS request a sandbox sends there and replacing what the request carried. The host is
 * exact, or `*.` and a domain for every name under it; an exact one wins.
 */
export type HostHeaders = Record<string, Record<string, string>>;

/** Why a sandbox's file could not be read or written. */
export class FileError extends Error {
  override readonly name = 'FileError';
  readonly code: 'not_found' | 'invalid' | 'unknown';

  constructor(code: FileError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** What the server does inside one sandbox. */
export interface SandboxApi {
  readText(path: string, signal: AbortSignal): Promise<string>;
  readBytes(path: string, signal: AbortSignal): Promise<Uint8Array>;
  write(path: string, content: string, signal: AbortSignal): Promise<void>;
  mkdir(path: string, signal: AbortSignal): Promise<void>;
  info(path: string, signal: AbortSignal): Promise<ReturnType<typeof RemoteFileInfo.parse>>;
  /** Starts a command and leaves it running. */
  dispatch(command: string, signal: AbortSignal): Promise<void>;
  /**
   * Runs a short platform command to its end. Never for agent commands: those go through the supervisor, so a lost
   * receipt can't run them twice. A search is ours, though its pattern is the agent's. The text must hold none of our
   * secrets (E2B logs it).
   */
  exec(command: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string }>;
  /**
   * Replaces every host's headers at once. They live at the provider, so nothing in the sandbox can read them. The
   * values are secrets: never log them.
   */
  setHeaders(headers: HostHeaders): Promise<void>;
}

/** The service sandboxes come from. A failure is a `WorkspaceError` where the reason is known. */
export interface Provider {
  /** The sandbox an earlier try of this creation already made, if its answer was lost; null when it made none. */
  recover(env: ProviderKeys, creation: SessionCreation, signal: AbortSignal): Promise<string | null>;
  create(env: ProviderKeys, creation: SessionCreation, installationId: string, signal: AbortSignal): Promise<string>;
  /** Every sandbox stamped with this installation's ID. A failed page fails the whole list. */
  list(env: ProviderKeys, installationId: string, signal: AbortSignal): Promise<ListedSandbox[]>;
  inspect(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<WorkspaceState>;
  /** Sets the auto-stop deadline to now + ttlSeconds, lower or higher. */
  renew(env: ProviderKeys, sandboxId: string, ttlSeconds: number, signal: AbortSignal): Promise<void>;
  /** Continues a stopped sandbox, or raises a running one's deadline. `expired` when it is gone. */
  resume(env: ProviderKeys, sandboxId: string, ttlSeconds: number, signal: AbortSignal): Promise<void>;
  /** Irreversible. An already-gone sandbox is a success. */
  delete(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<void>;
  open(env: ProviderKeys, sandboxId: string): SandboxApi;
}

export function checkFileSize(content: string) {
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new FileError('invalid', 'File exceeds 5 MiB');
}

// Upstream bodies are never surfaced: only the status decides the code.
export function statusError(status: number) {
  if (status === 404) return new FileError('not_found', 'Sandbox request failed');

  return new FileError(status === 400 ? 'invalid' : 'unknown', 'Sandbox request failed');
}
