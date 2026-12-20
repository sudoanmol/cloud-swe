/**
 * Path: server/src/sandbox/command-records.ts
 * Used by: server/src/git/tools.ts, server/src/sandbox/{background,command-lifecycle,commands}.ts, server/src/sessions/{keep-alive,projection}.ts, server/src/tools/{background,registry}.ts.
 * Purpose: The durable command record and its state machine: storage, cancel markers and the poll that ends every command.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { type CommandRecord, OpenCommandRecord } from '@cloud-swe/protocol';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { CommandOperation, type OpenCommandOperation, ShellProgress } from '@cloud-swe/protocol/tools';
import { FileError } from '@earendil-works/pi-durable/env';
import { type Duration, Effect, Schedule } from 'effect';

import { catalogStub } from '../env.ts';
import { type KvReader as Reader, readParsed } from '../storage.ts';
import { type TimingEnv, timingSettings } from '../workspaces/settings.ts';
import type { ToolHost } from './host.ts';
import { readRemoteFile, writeRemoteFile } from './remote.ts';
import { commandPrefix } from './runner.ts';

export const unresolvedReason = 'Remote command outcome is unresolved; no automatic re-execution';

/** How long a command may show no progress before it is declared lost. */
export type ProgressLimits = { missingMs: number; frozenMs: number };

export function watchingLimits(env: TimingEnv): ProgressLimits {
  const { commandSilenceMs } = timingSettings(env);

  return { missingMs: commandSilenceMs, frozenMs: commandSilenceMs };
}

// A cancel marker is already written: the supervisor saves before checking it, so a missing file cannot start later.
export function stoppingLimits(env: TimingEnv): ProgressLimits {
  return { missingMs: 0, frozenMs: timingSettings(env).commandStopMs };
}

// Provider outages are retried until the caller's deadline; they never prove a command is gone.
const READ_BACKOFF = Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('5 seconds')]);

const OPEN_PREFIX = 'command-open:';

const commandKey = (taskId: number) => 'command:' + taskId;

const endKey = (taskId: number) => 'command-end:' + taskId;

const OPEN_KINDS: ReadonlySet<string> = new Set(OpenCommandRecord.options.map((option) => option.shape.kind.value));

export type OpenRecord = OpenCommandOperation['record'];

export const isOpenRecord = (record: CommandRecord): record is OpenRecord => OPEN_KINDS.has(record.kind);

export function isOpen(operation: CommandOperation): operation is OpenCommandOperation {
  return isOpenRecord(operation.record);
}

export async function readCommand(storage: Reader, taskId: number): Promise<CommandOperation | undefined> {
  return readParsed(storage, commandKey(taskId), CommandOperation);
}

async function requireCommand(storage: Reader, taskId: number): Promise<CommandOperation> {
  return CommandOperation.parse(await storage.get<unknown>(commandKey(taskId)));
}

async function store(storage: Pick<DurableObjectStorage, 'put' | 'delete'>, operation: CommandOperation) {
  const id = operation.nativeTaskId;
  await storage.put(commandKey(id), operation);

  if (isOpen(operation)) await storage.put(OPEN_PREFIX + id, id);
  else await storage.delete(OPEN_PREFIX + id);
}

export async function saveCommand(host: ToolHost, operation: CommandOperation) {
  await host.storage.transaction((tx) => store(tx, operation));
}

export async function commandOperations(host: ToolHost) {
  const index = await host.storage.list<unknown>({ prefix: OPEN_PREFIX });
  const keys = [...index.values()].map((id) => commandKey(CommandOperation.shape.nativeTaskId.parse(id)));

  if (keys.length === 0) return [];
  const saved = await host.storage.get<unknown>(keys);

  return [...saved.values()].flatMap((raw) => {
    const operation = CommandOperation.parse(raw);

    return isOpen(operation) ? [operation] : [];
  });
}

async function updateOpen(
  host: ToolHost,
  taskId: number,
  change: (current: OpenCommandOperation, tx: DurableObjectTransaction) => Promise<CommandOperation> | CommandOperation,
): Promise<CommandOperation> {
  return host.storage.transaction(async (tx) => {
    const current = await requireCommand(tx, taskId);

    if (!isOpen(current)) return current;
    const next = await change(current, tx);
    await store(tx, next);

    return next;
  });
}

export function markUncertain(host: ToolHost, operation: CommandOperation) {
  return updateOpen(host, operation.nativeTaskId, (current) => ({
    ...current,
    record: { ...current.record, kind: 'uncertain', reason: unresolvedReason },
  }));
}

export const deletedReason =
  'The sandbox was deleted while the command was running, which ended it; it may have partially run and was not retried';

export const silentReason = 'Remote command stopped reporting; it may have partially run and was not retried';

/** The command's process is known to be gone, so it ends here instead of staying open and unresolved. */
export function markLost(host: ToolHost, operation: CommandOperation, reason: string) {
  return updateOpen(host, operation.nativeTaskId, (current) => {
    const { identity, output, outputBytes } = current.record;

    return { ...current, record: { kind: 'lost', identity, output, outputBytes, reason } };
  });
}

/** Only an open record becomes not started: a cancel that already marked it lost keeps its end. */
export async function markNotStarted(host: ToolHost, operation: CommandOperation) {
  await updateOpen(host, operation.nativeTaskId, (current) => ({
    ...current,
    record: { kind: 'not_started', identity: current.record.identity, reason: 'Cancelled before dispatch' },
  }));
}

export function requestInterruption(host: ToolHost, operation: CommandOperation) {
  return updateOpen(host, operation.nativeTaskId, (current) => ({
    ...current,
    record: { ...current.record, cancelRequested: true },
  }));
}

/** The supervisor's last report, kept whole when the command ended, so a replay hands Pi what the first run did. */
async function completedProgress(host: ToolHost, operation: CommandOperation): Promise<ShellProgress> {
  const progress = ShellProgress.parse(await host.storage.get<unknown>(endKey(operation.nativeTaskId)));

  if (operation.record.kind !== 'exited' || progress.kind !== 'exited') throw new Error('Command is not terminal');

  return progress;
}

export async function writeCancelMarker(
  host: ToolHost,
  workspace: WorkspaceRecord,
  identity: CommandRecord['identity'],
) {
  try {
    await writeRemoteFile(
      host.env,
      workspace,
      commandPrefix(identity) + '.cancel',
      'cancel',
      AbortSignal.timeout(5000),
    );
  } catch (error) {
    // A missing sandbox runs nothing, so there is nothing left to stop.
    if (!(error instanceof FileError && error.code === 'not_found')) throw error;
  }
}

// The sandbox's shell can write this file, so anything unreadable counts as no progress rather than a failure.
export async function readProgress(host: ToolHost, workspace: WorkspaceRecord, identity: CommandRecord['identity']) {
  let text: string;

  try {
    text = await readRemoteFile(host.env, workspace, commandPrefix(identity) + '.json', AbortSignal.timeout(5000));
  } catch (error) {
    if (error instanceof FileError && error.code === 'not_found') return null;
    throw error;
  }

  try {
    const progress = ShellProgress.parse(JSON.parse(text));

    return JSON.stringify(progress.identity) === JSON.stringify(identity) ? progress : null;
  } catch {
    return null;
  }
}

async function sandboxDeleted(host: ToolHost, workspace: WorkspaceRecord): Promise<boolean> {
  const state = await catalogStub(host.env)
    .workspaceState(workspace.sessionId, workspace.id, true)
    .catch(() => 'unreachable' as const);

  return state === 'deleted';
}

export type Verdict = { kind: 'waiting' } | { kind: 'silent' } | { kind: 'advanced'; progress: ShellProgress };

/**
 * Silence counts from the last progress seen, or from `reachedAt` (when this poll last reached the sandbox) if that is
 * later: after a pause or an outage, the supervisor needs a moment to beat again before an old heartbeat means anything.
 * Background commands pass no `reachedAt`: after a gap they watch for the next heartbeat instead. The first progress a
 * prepared record sees advances it whatever its heartbeat, so a supervisor that started late isn't taken for silent.
 */
export function judge(
  record: OpenRecord,
  progress: ShellProgress | null,
  limits: ProgressLimits,
  now: number,
  reachedAt = 0,
): Verdict {
  if (
    progress?.kind === 'exited' ||
    (progress !== null && (record.kind === 'prepared' || progress.heartbeat > record.heartbeat))
  )
    return { kind: 'advanced', progress };

  return now - Math.max(record.lastSeenAt, reachedAt) >= (progress === null ? limits.missingMs : limits.frozenMs)
    ? { kind: 'silent' }
    : { kind: 'waiting' };
}

/**
 * Reads until the supervisor reports past `from`, or `commandConfirmMs` pass; undefined if it never does. A silent verdict
 * on a command no one asked to stop is confirmed this way before it ends the command, because the read it came from may have been the one that woke a paused
 * sandbox: E2B resumes on any call, and that read sees the heartbeat from before the pause.
 */
export async function nextBeat(
  host: ToolHost,
  workspace: WorkspaceRecord,
  identity: OpenRecord['identity'],
  from: ShellProgress | null,
): Promise<ShellProgress | undefined> {
  const deadline = Date.now() + timingSettings(host.env).commandConfirmMs;
  const last = from?.kind === 'running' ? from.heartbeat : -1;

  for (;;) {
    await sleep(250);
    const next = await readProgress(host, workspace, identity);

    if (next && (next.kind === 'exited' || next.heartbeat > last)) return next;

    if (Date.now() >= deadline) return undefined;
  }
}

/** The last `limit` UTF-8 bytes of `text`, starting on a character boundary, so byte offsets into it stay exact. */
function utf8Tail(text: string, limit: number) {
  const bytes = new TextEncoder().encode(text);
  let start = Math.max(0, bytes.length - limit);

  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;

  return new TextDecoder().decode(bytes.subarray(start));
}

/** The record after the supervisor reported progress: running with a newer heartbeat, or exited. */
export function advance(record: OpenRecord, progress: ShellProgress, now: number): CommandRecord {
  const { identity, cancelRequested } = record;
  const retained = { output: utf8Tail(progress.output, 8192), outputBytes: progress.outputBytes };

  return progress.kind === 'exited'
    ? { ...retained, kind: 'exited', identity, exitCode: progress.exitCode, termination: progress.termination }
    : { ...retained, kind: 'running', identity, cancelRequested, heartbeat: progress.heartbeat, lastSeenAt: now };
}

async function reconcileCommand(
  host: ToolHost,
  workspace: WorkspaceRecord,
  operation: CommandOperation,
  limits: ProgressLimits,
  reachedAt: number,
): Promise<{ operation: CommandOperation; progress: ShellProgress | null }> {
  if (operation.record.kind === 'exited') return { operation, progress: await completedProgress(host, operation) };

  if (!isOpen(operation)) return { operation, progress: null };
  let progress: ShellProgress | null;

  try {
    progress = await readProgress(host, workspace, operation.record.identity);
  } catch (error) {
    // Only a deleted sandbox ends its commands for good; a paused one keeps them. Anything else is an outage, retried by
    // the caller.
    const state = await catalogStub(host.env).workspaceState(workspace.sessionId, workspace.id, true);

    if (state !== 'deleted') throw error;

    return { operation: await markLost(host, operation, deletedReason), progress: null };
  }

  let verdict = judge(operation.record, progress, limits, Date.now(), reachedAt);

  // A command already asked to stop needs no proof: its marker ends it either way, and a cancel shouldn't wait longer.
  if (verdict.kind === 'silent' && !operation.record.cancelRequested) {
    const moved = await nextBeat(host, workspace, operation.record.identity, progress);

    if (moved) {
      progress = moved;
      verdict = { kind: 'advanced', progress: moved };
    }
  }

  switch (verdict.kind) {
    case 'waiting':
      return { operation, progress };
    case 'silent':
      // A deleted sandbox answers a read like a missing file, so ask before calling the command silent.
      if (progress === null && (await sandboxDeleted(host, workspace)))
        return { operation: await markLost(host, operation, deletedReason), progress };

      // Before giving up, stop a supervisor that is merely slow or has not started yet.
      await writeCancelMarker(host, workspace, operation.record.identity);

      return { operation: await markLost(host, operation, silentReason), progress };
    case 'advanced':
      return {
        operation: await updateOpen(host, operation.nativeTaskId, async (current, tx) => {
          if (verdict.progress.kind === 'exited') {
            // Kept beside the record, which holds only a tail: the end stays readable if the sandbox loses /tmp.
            await tx.put(endKey(current.nativeTaskId), verdict.progress);
          }

          return { ...current, record: advance(current.record, verdict.progress, Date.now()) };
        }),
        progress,
      };
  }
}

/** Polls the command until it leaves its open states. Fails only when a deadline was given and passes first. */
export function pollCommand(
  host: ToolHost,
  workspace: WorkspaceRecord,
  initial: CommandOperation,
  options: {
    every: Duration.Input;
    deadline?: Duration.Input;
    limits?: ProgressLimits;
    onProgress?: (progress: ShellProgress) => Promise<void>;
  },
) {
  let operation = initial;
  // When this poll last reached the sandbox after a failed read, or first tried to.
  let reachedAt: number | undefined;

  const poll = Effect.tryPromise(async () => {
    reachedAt ??= Date.now();
    let result: Awaited<ReturnType<typeof reconcileCommand>>;

    try {
      result = await reconcileCommand(
        host,
        workspace,
        operation,
        options.limits ?? watchingLimits(host.env),
        reachedAt,
      );
    } catch (error) {
      reachedAt = undefined;
      throw error;
    }

    operation = result.operation;

    if (result.progress) await options.onProgress?.(result.progress);

    return result;
  }).pipe(
    Effect.retry({ schedule: READ_BACKOFF }),
    Effect.repeat({ schedule: Schedule.spaced(options.every), while: (result) => isOpen(result.operation) }),
  );

  return options.deadline === undefined ? poll : poll.pipe(Effect.timeout(options.deadline));
}
