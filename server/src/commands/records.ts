import { OperationId, RunId, ToolCallId } from '@cloud-swe/protocol';
import { FileError } from '@earendil-works/pi-durable/env';
import { type Duration, Effect, Schedule } from 'effect';
import { z } from 'zod';

import type { SessionStore } from '../core/session-store.ts';
import type { ToolHost } from '../core/tool-host.ts';
import { decode, encode } from '../db/state.ts';
import type { Env } from '../env.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { midCharacter } from './output-slice.ts';
import { commandPrefix, ShellProgress, CommandIdentity } from './supervisor.ts';

const commandOutput = { output: z.string().max(8192), outputBytes: z.number().int().nonnegative() };

// Only open commands can be cancelled or watched for liveness; terminal variants cannot represent either.
const openCommand = {
  identity: CommandIdentity,
  cancelRequested: z.boolean(),
  heartbeat: z.int().nonnegative(),
  lastSeenAt: z.number().nonnegative(),
  ...commandOutput,
};

const OpenCommandRecord = z.discriminatedUnion('kind', [
  z.strictObject({ ...openCommand, kind: z.literal('prepared') }),
  z.strictObject({ ...openCommand, kind: z.literal('running') }),
  z.strictObject({ ...openCommand, kind: z.literal('uncertain'), reason: z.string().min(1) }),
]);

export const CommandRecord = z.discriminatedUnion('kind', [
  ...OpenCommandRecord.options,
  z.strictObject({
    ...commandOutput,
    kind: z.literal('exited'),
    identity: CommandIdentity,
    exitCode: z.int(),
    termination: z.enum(['exit', 'cancelled', 'timeout']),
  }),
  // The supervisor is gone or never ran. A cancel marker stops a late start, but work it began may have happened.
  z.strictObject({ ...commandOutput, kind: z.literal('lost'), identity: CommandIdentity, reason: z.string().min(1) }),
]);

export type CommandRecord = z.infer<typeof CommandRecord>;

// Private receipt, not a second Pi scheduler or a public shell endpoint.
export const CommandOperation = z.strictObject({
  record: CommandRecord,
  nativeTaskId: z.number().int().positive(),
  toolCallId: ToolCallId,
  parentToolCallId: ToolCallId.nullable().default(null),
  messageOperationId: OperationId,
  runId: RunId,
  intent: z.string().max(100_000),
});

export type CommandOperation = z.infer<typeof CommandOperation>;

export const OpenCommandOperation = CommandOperation.extend({ record: OpenCommandRecord });

export type OpenCommandOperation = z.infer<typeof OpenCommandOperation>;

export const unresolvedReason = 'Remote command outcome is unresolved; no automatic re-execution';

/** How long a command may show no progress before it is declared lost. */
export type ProgressLimits = { missingMs: number; frozenMs: number };

export function watchingLimits(env: Pick<Env, 'COMMAND_SILENCE_MS'>): ProgressLimits {
  return { missingMs: env.COMMAND_SILENCE_MS, frozenMs: env.COMMAND_SILENCE_MS };
}

// A cancel marker is already written: the supervisor saves before checking it, so a missing file cannot start later.
export function stoppingLimits(env: Pick<Env, 'COMMAND_STOP_MS'>): ProgressLimits {
  return { missingMs: 0, frozenMs: env.COMMAND_STOP_MS };
}

// Provider outages are retried until the caller's deadline; they never prove a command is gone.
const READ_BACKOFF = Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('5 seconds')]);

export type OpenRecord = OpenCommandOperation['record'];

export const isOpenRecord = (record: CommandRecord): record is OpenRecord =>
  record.kind !== 'exited' && record.kind !== 'lost';

export function isOpen(operation: CommandOperation): operation is OpenCommandOperation {
  return isOpenRecord(operation.record);
}

export function readCommand(store: SessionStore, taskId: number): CommandOperation | undefined {
  return store.db.record(
    CommandOperation,
    'SELECT record FROM commands WHERE session_id = ? AND task_id = ?',
    store.id,
    taskId,
  );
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
  return store.db
    .records(CommandOperation, 'SELECT record FROM commands WHERE session_id = ? AND open ORDER BY task_id', store.id)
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

/** The record of a command whose process is known to be gone: it ends here instead of staying open and unresolved. */
export const lost = ({ identity, output, outputBytes }: OpenRecord, reason: string): CommandRecord => ({
  kind: 'lost',
  identity,
  output,
  outputBytes,
  reason,
});

export const markLost = (host: ToolHost, operation: CommandOperation, reason: string) =>
  updateOpen(host, operation.nativeTaskId, (current) => ({ ...current, record: lost(current.record, reason) }));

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

export async function writeCancelMarker(sandbox: Sandbox, identity: CommandRecord['identity']) {
  try {
    await sandbox.write(commandPrefix(identity) + '.cancel', 'cancel', AbortSignal.timeout(5000));
  } catch (error) {
    // A missing sandbox runs nothing, so there is nothing left to stop.
    if (!(error instanceof FileError && error.code === 'not_found')) throw error;
  }
}

// The sandbox's shell can write this file, so anything unreadable counts as no progress rather than a failure.
export async function readProgress(sandbox: Sandbox, identity: CommandRecord['identity']) {
  let text: string;

  try {
    text = await sandbox.readText(commandPrefix(identity) + '.json', AbortSignal.timeout(5000));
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
const sandboxDeleted = async ({ store, workspaces }: ToolHost, sandbox: Sandbox): Promise<boolean> =>
  (await workspaces.state(store.id, sandbox.id, true)) === 'deleted';

type Verdict = { kind: 'waiting' } | { kind: 'silent' } | { kind: 'advanced'; progress: ShellProgress };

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

  while (midCharacter(bytes[start])) start++;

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
 * Reads until the supervisor reports past `from`, or `COMMAND_CONFIRM_MS` pass; undefined if it never does. A silent
 * verdict is confirmed this way before it ends a command nobody asked to stop, because the read it came from may have
 * been the one that woke a paused sandbox: E2B resumes on any call, and that read sees the heartbeat from before the
 * pause.
 */
function nextBeat(
  host: ToolHost,
  sandbox: Sandbox,
  identity: OpenRecord['identity'],
  from: ShellProgress | null,
): Promise<ShellProgress | undefined> {
  const last = from?.kind === 'running' ? from.heartbeat : -1;

  return Effect.promise(() => readProgress(sandbox, identity)).pipe(
    Effect.map((next) => (next && (next.kind === 'exited' || next.heartbeat > last) ? next : undefined)),
    Effect.delay('250 millis'),
    Effect.repeat({ until: Boolean, schedule: Schedule.during(host.env.COMMAND_CONFIRM_MS) }),
    Effect.runPromise,
  );
}

type Look = { progress: ShellProgress | null; verdict: Verdict | { kind: 'deleted' } };

/**
 * Reads what the supervisor of an open command last reported and says what it means. Throws when the sandbox can't be
 * reached, which says nothing about the command. `prove` says when to watch the heartbeat move before trusting the
 * read: on `silence`, or also when the command looks alive (`always`). `never` is for a command already asked to stop:
 * its marker ends it either way, and a cancel shouldn't wait longer.
 */
export async function look(
  host: ToolHost,
  sandbox: Sandbox,
  record: OpenRecord,
  limits: ProgressLimits,
  { reachedAt, prove }: { reachedAt?: number; prove: 'never' | 'silence' | 'always' },
): Promise<Look> {
  const { identity } = record;
  let progress: ShellProgress | null;

  try {
    progress = await readProgress(sandbox, identity);
  } catch (error) {
    if (!(await sandboxDeleted(host, sandbox))) throw error;

    return { progress: null, verdict: { kind: 'deleted' } };
  }

  const verdict = judge(record, progress, limits, Date.now(), reachedAt);

  if (verdict.kind !== 'silent' && !(prove === 'always' && progress?.kind === 'running')) return { progress, verdict };
  const moved = prove === 'never' ? undefined : await nextBeat(host, sandbox, identity, progress);

  if (moved) return { progress: moved, verdict: { kind: 'advanced', progress: moved } };

  // A deleted sandbox answers a read like a missing file, so ask before calling the command silent.
  if (await sandboxDeleted(host, sandbox)) return { progress: null, verdict: { kind: 'deleted' } };

  // Before giving up, stop a supervisor that is merely slow or has not started yet.
  await writeCancelMarker(sandbox, identity);

  return { progress, verdict: { kind: 'silent' } };
}

/** The record after a look. It may have moved on since the look read it, so an older heartbeat never replaces a newer. */
export function after(
  record: OpenRecord,
  { verdict }: Look,
  reasons: { deleted: string; silent: string },
  now: number,
): CommandRecord {
  switch (verdict.kind) {
    case 'waiting':
      return record;
    case 'deleted':
    case 'silent':
      return lost(record, reasons[verdict.kind]);
    case 'advanced': {
      const { progress } = verdict;

      return progress.kind === 'running' && record.kind === 'running' && progress.heartbeat < record.heartbeat
        ? record
        : advance(record, progress, now);
    }
  }
}

async function reconcileCommand(
  host: ToolHost,
  sandbox: Sandbox,
  operation: CommandOperation,
  limits: ProgressLimits,
  reachedAt: number,
): Promise<{ operation: CommandOperation; progress: ShellProgress | null }> {
  if (operation.record.kind === 'exited') return { operation, progress: completedProgress(host, operation) };

  if (!isOpen(operation)) return { operation, progress: null };
  const prove = operation.record.cancelRequested ? 'never' : 'silence';
  const seen = await look(host, sandbox, operation.record, limits, { reachedAt, prove });

  if (seen.verdict.kind === 'waiting') return { operation, progress: seen.progress };

  return {
    operation: updateOpen(
      host,
      operation.nativeTaskId,
      (current) => ({
        ...current,
        record: after(current.record, seen, { deleted: deletedReason, silent: silentReason }, Date.now()),
      }),
      // Kept beside the record, which holds only a tail: the end stays readable if the sandbox loses /tmp.
      seen.progress?.kind === 'exited' ? seen.progress : undefined,
    ),
    progress: seen.progress,
  };
}

/** Polls the command until it leaves its open states. Fails only when a deadline was given and passes first. */
export function pollCommand(
  host: ToolHost,
  sandbox: Sandbox,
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
      result = await reconcileCommand(host, sandbox, operation, options.limits ?? watchingLimits(host.env), reachedAt);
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
