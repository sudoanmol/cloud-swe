/**
 * Path: server/src/sandbox/command-records.ts
 * Used by: server/src/git/tools.ts, server/src/sandbox/{background,command-lifecycle,commands}.ts, server/src/sessions/{keep-alive,projection}.ts, server/src/tools/{background,registry}.ts.
 * Purpose: The durable command record and its state machine: storage, cancel markers and the poll that ends every command.
 */

import { type CommandRecord, OpenCommandRecord } from '@cloud-swe/protocol';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { CommandOperation, type OpenCommandOperation, ShellProgress } from '@cloud-swe/protocol/tools';
import { FileError } from '@earendil-works/pi-durable/env';
import { type Duration, Effect, Schedule } from 'effect';

import { decode, encode } from '../db/state.ts';
import type { SessionStore } from '../session-store.ts';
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

const OPEN_KINDS: ReadonlySet<string> = new Set(OpenCommandRecord.options.map((option) => option.shape.kind.value));

export type OpenRecord = OpenCommandOperation['record'];

export const isOpenRecord = (record: CommandRecord): record is OpenRecord => OPEN_KINDS.has(record.kind);

export function isOpen(operation: CommandOperation): operation is OpenCommandOperation {
  return isOpenRecord(operation.record);
}

export function readCommand(store: SessionStore, taskId: number): CommandOperation | undefined {
  const row = store.db.sql
    .query<{ record: string }, [string, number]>('SELECT record FROM commands WHERE session_id = ? AND task_id = ?')
    .get(store.id, taskId);

  return row ? decode(CommandOperation, row.record) : undefined;
}

/** `ended` is the supervisor's last report of a command that exited. */
export function saveCommand(store: SessionStore, operation: CommandOperation, ended?: ShellProgress) {
  store.db.sql
    .query(
      `INSERT INTO commands (session_id, task_id, open, record, ended) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session_id, task_id) DO UPDATE
       SET open = excluded.open, record = excluded.record, ended = excluded.ended`,
    )
    .run(
      store.id,
      operation.nativeTaskId,
      isOpen(operation),
      encode(CommandOperation, operation),
      ended ? encode(ShellProgress, ended) : null,
    );
}

/** The commands of tool calls that have not ended, as far as is known. */
export function openCommands(store: SessionStore): OpenCommandOperation[] {
  return store.db.sql
    .query<{ record: string }, [string]>('SELECT record FROM commands WHERE session_id = ? AND open ORDER BY task_id')
    .all(store.id)
    .map(({ record }) => decode(CommandOperation, record))
    .filter(isOpen);
}

/** Changes an open command as one write. An ended one is returned as it is: an end is final. */
function updateOpen(
  { store }: Pick<ToolHost, 'store'>,
  taskId: number,
  change: (current: OpenCommandOperation) => CommandOperation,
  ended?: ShellProgress,
): CommandOperation {
  return store.transaction(() => {
    const current = readCommand(store, taskId);

    if (!current) throw new Error('Missing command');

    if (!isOpen(current)) return current;
    const next = change(current);
    saveCommand(store, next, ended);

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
export function markNotStarted(host: ToolHost, operation: CommandOperation) {
  updateOpen(host, operation.nativeTaskId, (current) => ({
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
function completedProgress({ store }: ToolHost, operation: CommandOperation): ShellProgress {
  const row = store.db.sql
    .query<{ ended: string | null }, [string, number]>(
      'SELECT ended FROM commands WHERE session_id = ? AND task_id = ?',
    )
    .get(store.id, operation.nativeTaskId);

  if (!row?.ended) throw new Error('Command is not terminal');

  return decode(ShellProgress, row.ended);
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

/**
 * Whether the sandbox is gone, which ends its commands for good. A paused one keeps them, and an unreachable one says
 * nothing.
 */
export const sandboxDeleted = async ({ workspaces }: ToolHost, workspace: WorkspaceRecord): Promise<boolean> =>
  (await workspaces.state(workspace.sessionId, workspace.id, true)) === 'deleted';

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

/**
 * Reads until the supervisor reports past `from`, or `commandConfirmMs` pass; undefined if it never does. A silent
 * verdict is confirmed this way before it ends a command nobody asked to stop, because the read it came from may have
 * been the one that woke a paused sandbox: E2B resumes on any call, and that read sees the heartbeat from before the
 * pause.
 */
export function nextBeat(
  host: ToolHost,
  workspace: WorkspaceRecord,
  identity: OpenRecord['identity'],
  from: ShellProgress | null,
): Promise<ShellProgress | undefined> {
  const last = from?.kind === 'running' ? from.heartbeat : -1;

  return Effect.promise(() => readProgress(host, workspace, identity)).pipe(
    Effect.map((next) => (next && (next.kind === 'exited' || next.heartbeat > last) ? next : undefined)),
    Effect.delay('250 millis'),
    Effect.repeat({ until: Boolean, schedule: Schedule.during(timingSettings(host.env).commandConfirmMs) }),
    Effect.runPromise,
  );
}

async function reconcileCommand(
  host: ToolHost,
  workspace: WorkspaceRecord,
  operation: CommandOperation,
  limits: ProgressLimits,
  reachedAt: number,
): Promise<{ operation: CommandOperation; progress: ShellProgress | null }> {
  if (operation.record.kind === 'exited') return { operation, progress: completedProgress(host, operation) };

  if (!isOpen(operation)) return { operation, progress: null };
  let progress: ShellProgress | null;

  try {
    progress = await readProgress(host, workspace, operation.record.identity);
  } catch (error) {
    // Anything but a deleted sandbox is an outage, retried by the caller.
    if (!(await sandboxDeleted(host, workspace))) throw error;

    return { operation: markLost(host, operation, deletedReason), progress: null };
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
        return { operation: markLost(host, operation, deletedReason), progress };

      // Before giving up, stop a supervisor that is merely slow or has not started yet.
      await writeCancelMarker(host, workspace, operation.record.identity);

      return { operation: markLost(host, operation, silentReason), progress };
    case 'advanced': {
      const { progress: seen } = verdict;

      return {
        operation: updateOpen(
          host,
          operation.nativeTaskId,
          (current) => ({ ...current, record: advance(current.record, seen, Date.now()) }),
          // Kept beside the record, which holds only a tail: the end stays readable if the sandbox loses /tmp.
          seen.kind === 'exited' ? seen : undefined,
        ),
        progress,
      };
    }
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
