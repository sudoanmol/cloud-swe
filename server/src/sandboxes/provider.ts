import type { Session } from '@cloud-swe/protocol';
import type { Duration } from 'effect';
import { z } from 'zod';

import type { Env } from '../env.ts';
import type { WorkspaceError } from './errors.ts';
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
// The most a caller may ask for instead, for bytes the server itself moves.
export const MAX_TRANSFER_BYTES = 67_108_864;

export const FileContent = z.strictObject({ content: z.string().max(400_000) });

export type ProviderKeys = Pick<Env, 'DOCKER_SANDBOX_URL' | 'DOCKER_SANDBOX_TOKEN'> &
  Partial<
    Pick<
      Env,
      | 'MASTER_KEY'
      | 'BOAT_API_KEY'
      | 'BOAT_SNAPSHOT'
      | 'INSTABOX_API_KEY'
      | 'INSTABOX_SNAPSHOT'
      | 'SANDBOX_IDLE_MINUTES'
      | 'TUNNELS_SOCKET'
    >
  >;
export type WorkspaceState = Session['workspace']['state'];

/** A sandbox as its provider lists it. `installationId` is the installation that created it, if it carries one. */
export type ListedSandbox = { sandboxId: string; installationId: string | undefined; startedAt: number };

/**
 * Headers by exact host, set on every HTTPS request a sandbox sends there and replacing what the request carried.
 */
export type HostHeaders = Record<string, Record<string, string>>;

/** Why a sandbox's file could not be read or written. */
export class FileError extends Error {
  override readonly name = 'FileError';
  readonly code: 'not_found' | 'invalid' | 'no_space' | 'unknown';

  constructor(code: FileError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Stays connected to a dispatched command. `ended` is called once, when the command ends or the connection drops, so it
 * only means that now is a good time to look. `signal` closes the connection, which counts as a drop, and the command
 * goes on.
 */
type EndListener = { ended: () => void; signal: AbortSignal };

/** What the server does inside one sandbox. `maxBytes` is `MAX_FILE_BYTES` by default, and `MAX_TRANSFER_BYTES` at most. */
export interface SandboxApi {
  readText(path: string, signal: AbortSignal): Promise<string>;
  readBytes(path: string, signal: AbortSignal, maxBytes?: number): Promise<Uint8Array>;
  write(path: string, content: string | Uint8Array, signal: AbortSignal, maxBytes?: number): Promise<void>;
  mkdir(path: string, signal: AbortSignal): Promise<void>;
  info(path: string, signal: AbortSignal): Promise<ReturnType<typeof RemoteFileInfo.parse>>;
  /**
   * Starts a command and leaves it running. Resolves once it has started, and `signal` covers only that. Rejects when the
   * start fails or either signal is aborted before it; `ended` may then never be called.
   */
  dispatch(command: string, signal: AbortSignal, listener?: EndListener): Promise<void>;
  /**
   * Runs a short platform command to its end. Never for agent commands: those go through the supervisor, so a lost
   * receipt can't run them twice. Its text must hold no secret: every program in the sandbox can read it.
   */
  exec(command: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string }>;
  /**
   * Replaces every host's headers at once. They live at the provider, so nothing in the sandbox can read them. The
   * values are secrets: never log them.
   */
  setHeaders(headers: HostHeaders): Promise<void>;
  /**
   * Opens the way to the sandbox if it is lost, so that a command sent next arrives at once. Missing where there is none
   * to lose.
   */
  connect?(signal: AbortSignal): Promise<unknown>;
  /** Whether the headers set last are in force, or will be when the sandbox wakes. Missing where the provider keeps them. */
  hasHeaders?(): boolean;
}

/** A copy to make: the ID of the sandbox it is made from, and the workspace and chat it is for. */
export type CopyRequest = {
  from: string;
  to: SessionCreation['workspaceId'];
  chat: SessionCreation['sessionId'];
  installationId: string;
  /** Calls from the same assistant turn share this key so a provider can reuse one saved snapshot across them. */
  batch?: string;
  /**
   * Told what a provider in the cloud answered to the start, as soon as it has. Our own server tells nothing here: the line asks it every
   * few seconds anyway.
   */
  heard?: (failed?: WorkspaceError) => void;
};

/** A save of a sandbox started early while the model still writes a subagent's task. */
export type CopyPrep = {
  /** Associates this save with the assistant turn's batch key once the answer is saved. */
  bind: (batch: string) => void;
  /** Drops this holder's reference; when no copy uses it, the save is aborted and deleted. */
  release: () => void;
};

/** What a new sandbox is made with. */
export type CreateStamp = {
  /** This installation's own ID, which is all the orphan sweep ever lists by. */
  installationId: string;
  /** The same for tries of which one may have made it without a clear answer, and new after a refusal. */
  once: string;
};

/** Runs a wait that others in line for a sandbox needn't stand behind. */
type Aside = <T>(wait: () => Promise<T>) => Promise<T>;

/** What a provider tells while it wakes a sandbox. */
export type Resuming = {
  /** Runs a wait that is about this sandbox alone. */
  aside: Aside;
  /** Called before the start of one that lost what it wrote after its last save. */
  goesBack: (savedAt: string | undefined) => void;
};

/** Room-queueing timings and backoff behavior when a provider has no capacity. */
type RoomPolicy = {
  waitMs: number;
  silentMs: number;
  pauses: boolean;
  restMs: number;
};

/** Provider-specific operational limits and capabilities, so shared orchestration never branches on provider names. */
export type ProviderPolicy = {
  /** Where the command supervisor writes its progress files inside a sandbox. */
  recordsDir: string;
  /** How long a copy or resume call may take before timing out. */
  timeouts: { copy: Duration.Input; resume: Duration.Input };
  /** How many days an inactive sandbox is kept before the sweep deletes it. */
  keepDays: number;
  /** Idle auto-stop deadline in seconds once a run ends. */
  idleSeconds: (env: Pick<Env, 'SANDBOX_IDLE_MINUTES'>) => number;
  /** Whether active runs must keep at least the idle deadline (for providers that lose RAM on sleep). */
  activeFloorIdle: boolean;
  /** The folders of its parent that a copy for a subagent starts without. None where it has them all. */
  copyLacks: string[];
  /** Room-queueing timings and backoff behavior when the provider has no capacity. */
  room: (
    env: Pick<Env, 'ROOM_WAIT_MS' | 'ROOM_SILENT_MS' | 'CLOUD_WAIT_MS' | 'CLOUD_SILENT_MS' | 'CLOUD_REST_MS'>,
  ) => RoomPolicy;
};

/** The service sandboxes come from. A failure is a `WorkspaceError` where the reason is known. */
export interface Provider {
  readonly policy: ProviderPolicy;
  /** The sandbox an earlier try of this creation already made, if its answer was lost; null when it made none. */
  recover(env: ProviderKeys, creation: SessionCreation, signal: AbortSignal): Promise<string | null>;
  /** `expired` when it made one for an earlier try, under the workspace's own ID, and has deleted that since. */
  create(env: ProviderKeys, creation: SessionCreation, stamp: CreateStamp, signal: AbortSignal): Promise<string>;
  /** Every sandbox stamped with this installation's ID. A failed page fails the whole list. */
  list(env: ProviderKeys, installationId: string, signal: AbortSignal): Promise<ListedSandbox[]>;
  inspect(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<WorkspaceState>;
  /** Sets the auto-stop deadline to now + ttlSeconds, lower or higher. */
  renew(env: ProviderKeys, sandboxId: string, ttlSeconds: number, signal: AbortSignal): Promise<void>;
  /** The same for one that is at work, where the provider makes a difference. */
  work?(env: ProviderKeys, sandboxId: string, ttlSeconds: number, signal: AbortSignal): Promise<void>;
  /**
   * Continues a stopped sandbox, or raises a running one's deadline. `expired` when it is gone.
   */
  resume(
    env: ProviderKeys,
    sandboxId: string,
    ttlSeconds: number,
    signal: AbortSignal,
    resuming: Resuming,
  ): Promise<void>;
  /** Stops a running sandbox now, with its files and programs, as its deadline would. */
  sleep(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<void>;
  /** Irreversible. An already-gone sandbox is a success. */
  delete(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<void>;
  /** `chat` is only for logs. */
  open(env: ProviderKeys, sandboxId: string, chat?: string): SandboxApi;
  /**
   * Waits until a sandbox that starts can be used, and returns the state it has then. Where it is missing, `inspect` is
   * asked every two seconds.
   */
  started?: (
    env: ProviderKeys,
    sandboxId: string,
    chat: string | undefined,
    signal: AbortSignal,
  ) => Promise<WorkspaceState>;
  /**
   * Whether the plan has starts left for what no person asked for, as the provider says now. Missing where starts have no
   * limit.
   */
  hasSpareStart?: (env: ProviderKeys, kind: 'creates' | 'wakes', signal: AbortSignal) => Promise<boolean>;
  /**
   * Makes a sandbox with the files of another one, which must be awake, and with nothing of what runs there, and returns
   * its ID. After a failure for which `madeNothing` doesn't hold there may be one, for `deleteCopy`.
   */
  copy(env: ProviderKeys, request: CopyRequest, signal: AbortSignal): Promise<string>;
  /** Starts preparing a copy's save early before `copy` is called, where that saves time without using a start. */
  prepareCopy?(env: ProviderKeys, from: string, installationId: string, chat?: string): CopyPrep;
  /** Deletes what a copy made for this workspace, if it made one, however far it came. */
  deleteCopy(env: ProviderKeys, workspaceId: string, signal: AbortSignal): Promise<void>;
  /** Deletes what copies of this installation left behind that is no sandbox. Missing where nothing can be left. */
  tidy?(env: ProviderKeys, installationId: string, signal: AbortSignal): Promise<void>;
}

export const fileLimit = (maxBytes = MAX_FILE_BYTES) => Math.min(maxBytes, MAX_TRANSFER_BYTES);

export function checkFileSize(size: number, limit: number) {
  if (size > limit) throw new FileError('invalid', `File exceeds ${limit / 1_048_576} MiB`);
}

/**
 * Starts a command whose connection stays open. The signal `start` gets follows `signal` until the command has started,
 * and the listener's until the end.
 */
export async function startHeard<Started>(
  signal: AbortSignal,
  listener: EndListener,
  start: (signal: AbortSignal) => Promise<Started>,
): Promise<Started> {
  const starting = new AbortController();
  const abort = () => starting.abort(signal.reason);

  if (signal.aborted) abort();
  signal.addEventListener('abort', abort);

  try {
    return await start(AbortSignal.any([starting.signal, listener.signal]));
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// Upstream bodies are never surfaced: only the status decides the code, and what the model is told.
export function statusError(status: number) {
  if (status === 404) return new FileError('not_found', 'Nothing is there');
  if (status === 400) return new FileError('invalid', 'It is a folder, or cannot be used as a file');
  if (status === 507) return new FileError('no_space', "The sandbox's disk is full");

  return new FileError('unknown', 'The sandbox gave no reason, so look at the path with bash');
}
