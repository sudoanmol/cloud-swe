import { OperationId, RunId, Timestamp, ToolCallId } from '@cloud-swe/protocol';
import { Clock, type Duration, Effect, Schedule } from 'effect';
import { z } from 'zod';

import { decode, encode } from '../db/state.ts';
import type { CallRef } from '../harness/entries.ts';
import type { SessionStore } from '../harness/session-store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import { logEvent } from '../lib/errors.ts';
import { recordsAt, type Sandbox } from '../sandboxes/index.ts';
import { FileError } from '../sandboxes/provider.ts';
import { readWorkspace } from '../sandboxes/store.ts';
import {
  type CommandEvent,
  CommandRecord,
  isOpenRecord,
  judge,
  type OpenRecord,
  type ProgressLimits,
  transition,
  type Verdict,
  watchingLimits,
} from './state.ts';
import { commandPrefix, ShellProgress } from './supervisor.ts';

// What a tool call started in the sandbox. The call that finds it again after a restart goes on from it.
export const CommandOperation = z.strictObject({
  record: CommandRecord,
  call: z.strictObject({ entryId: z.int().positive(), callId: ToolCallId }),
  messageOperationId: OperationId,
  runId: RunId,
  startedAt: Timestamp,
  intent: z.string().max(100_000),
  /** Whether it goes on as a background command. */
  handedOver: z.boolean(),
});

export type CommandOperation = z.infer<typeof CommandOperation>;

export type OpenCommandOperation = CommandOperation & { record: OpenRecord };

// Provider outages are retried until the caller's deadline; they never prove a command is gone.
const READ_BACKOFF = Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('5 seconds')]);

export function isOpen(operation: CommandOperation): operation is OpenCommandOperation {
  return !operation.handedOver && isOpenRecord(operation.record);
}

const CALL = 'session_id = ? AND assistant_entry_id = ? AND tool_call_id = ?';

/** The command a tool call started, if it did. */
export function readCommand(store: SessionStore, { entryId, callId }: CallRef): CommandOperation | undefined {
  return store.db.record(CommandOperation, `SELECT record FROM commands WHERE ${CALL}`, store.id, entryId, callId);
}

/** `ended` is the supervisor's last report of a command that exited or was handed over. */
export function saveCommand(store: SessionStore, operation: CommandOperation, ended?: ShellProgress) {
  store.db.sql
    .query(
      `INSERT INTO commands (session_id, assistant_entry_id, tool_call_id, open, record, ended) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, assistant_entry_id, tool_call_id) DO UPDATE
       SET open = excluded.open, record = excluded.record, ended = excluded.ended`,
    )
    .run(
      store.id,
      operation.call.entryId,
      operation.call.callId,
      isOpen(operation),
      encode(CommandOperation, operation),
      ended ? encode(ShellProgress, ended) : null,
    );
}

/** The commands of tool calls that have not ended, as far as is known. */
export function openCommands(store: SessionStore): OpenCommandOperation[] {
  return store.db
    .records(
      CommandOperation,
      'SELECT record FROM commands WHERE session_id = ? AND open ORDER BY assistant_entry_id, tool_call_id',
      store.id,
    )
    .filter(isOpen);
}

type LoggedCommand = {
  chat: string;
  run?: string;
  record: CommandRecord;
  startedAt: string;
  kind: 'call' | 'background';
};

/** Logs a command's start, and its end once its record says one: never its text or what it wrote. */
export function logCommand({ chat, run, record, startedAt, kind }: LoggedCommand) {
  const { identity, stoppedBy } = record;
  const about = { chat, run, command: identity.operationId, sandbox: identity.workspaceId, kind };

  if (isOpenRecord(record)) return logEvent('Command started', about);
  const how =
    record.kind === 'exited'
      ? { exitCode: record.exitCode, outcome: record.termination }
      : { outcome: 'lost', reason: record.cause };
  const ended = { ...about, ...how, stoppedBy, ms: Date.now() - Date.parse(startedAt) };
  logEvent('Command ended', ended, record.kind === 'lost' ? 'warn' : 'info');
}

/** Moves a call's command on, as one write. `ended` is the supervisor's last report of one that exited. */
export function moveCommand(
  { store }: Pick<ToolHost, 'store'>,
  call: CallRef,
  event: CommandEvent,
  ended?: ShellProgress,
): CommandOperation {
  return store.transaction(() => {
    const current = readCommand(store, call);

    if (!current) throw new Error('Missing command');
    if (!isOpen(current)) return current;
    const record = transition(current.record, event);

    if (record === current.record) return current;
    const next = { ...current, record };
    saveCommand(store, next, ended);
    if (!isOpen(next)) logCommand({ ...next, chat: store.id, run: next.runId, kind: 'call' });

    return next;
  });
}

/** The supervisor's last report, kept whole when the call had its answer, so one run again answers what the first did. */
export function lastReport({ store }: Pick<ToolHost, 'store'>, { call }: CommandOperation): ShellProgress | undefined {
  const row = store.db.sql
    .query<{ ended: string | null }, [string, number, string]>(`SELECT ended FROM commands WHERE ${CALL}`)
    .get(store.id, call.entryId, call.callId);

  return row?.ended ? decode(ShellProgress, row.ended) : undefined;
}

/** Where all of a command's output is, also once the server has forgotten the command or can't reach its sandbox. */
export const logOf = ({ store }: Pick<ToolHost, 'store'>, { identity }: Pick<ShellProgress, 'identity'>) =>
  `${commandPrefix({ records: recordsAt(readWorkspace(store.db, identity.workspaceId)?.provider) }, identity)}.log`;

export async function writeCancelMarker(sandbox: Sandbox, identity: CommandRecord['identity']) {
  try {
    await sandbox.write(commandPrefix(sandbox, identity) + '.cancel', 'cancel', timeoutSignal(5000));
  } catch (error) {
    // A missing sandbox runs nothing, so there is nothing left to stop.
    if (!(error instanceof FileError && error.code === 'not_found')) throw error;
  }
}

// The sandbox's shell can write this file, so anything unreadable counts as no progress rather than a failure.
export async function readProgress(sandbox: Sandbox, identity: CommandRecord['identity']) {
  let text: string;

  try {
    text = await sandbox.readText(commandPrefix(sandbox, identity) + '.json', timeoutSignal(5000));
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
export async function sandboxDeleted({ store, workspaces }: ToolHost, workspaceId: string): Promise<boolean> {
  const place = store.place();

  return !place || (await workspaces.state(place.sessionId, workspaceId, true)) === 'deleted';
}

/**
 * Reads until the supervisor reports past `from`, or `COMMAND_CONFIRM_MS` pass; undefined if it never does. A silent
 * verdict is confirmed this way before it ends a command nobody asked to stop, because the read it came from may have
 * been the first after a sleep, and that read sees the heartbeat from before it.
 */
function nextBeat(
  host: ToolHost,
  sandbox: Sandbox,
  identity: OpenRecord['identity'],
  from: ShellProgress | null,
  clock?: Clock.Clock,
): Promise<ShellProgress | undefined> {
  const last = from?.kind === 'running' ? from.heartbeat : -1;
  const beat = Effect.promise(() => readProgress(sandbox, identity)).pipe(
    Effect.map((next) => (next && (next.kind === 'exited' || next.heartbeat > last) ? next : undefined)),
    Effect.delay('250 millis'),
    Effect.repeat({ until: Boolean, schedule: Schedule.during(host.env.COMMAND_CONFIRM_MS) }),
  );

  return Effect.runPromise(clock ? Effect.provideService(beat, Clock.Clock, clock) : beat);
}

type Look = { progress: ShellProgress | null; verdict: Verdict };

/**
 * Reads what the supervisor of an open command last reported and says what it means. Throws when the sandbox can't be
 * reached, which says nothing about the command. `prove` says when to watch the heartbeat move before trusting the
 * read: on `silence`, or also when the command looks alive (`always`). `never` is for a command already asked to stop:
 * its marker ends it either way, and a cancel shouldn't wait longer. `clock` is the clock its timers run on.
 */
export async function look(
  host: ToolHost,
  sandbox: Sandbox,
  record: OpenRecord,
  limits: ProgressLimits,
  { reachedAt, prove, clock }: { reachedAt?: number; prove: 'never' | 'silence' | 'always'; clock?: Clock.Clock },
): Promise<Look> {
  const { identity } = record;
  const now = () => clock?.currentTimeMillisUnsafe() ?? Date.now();

  // It ran in one that was replaced since, and knows nothing of this one.
  if (identity.workspaceId !== sandbox.id) return { progress: null, verdict: { kind: 'sandbox_deleted' } };
  let progress: ShellProgress | null;

  try {
    progress = await readProgress(sandbox, identity);
  } catch (error) {
    if (!(await sandboxDeleted(host, sandbox.id))) throw error;

    return { progress: null, verdict: { kind: 'sandbox_deleted' } };
  }

  const verdict = judge(record, progress, limits, now(), reachedAt);

  if (verdict.kind !== 'silent' && !(prove === 'always' && progress?.kind === 'running')) return { progress, verdict };
  const moved = prove === 'never' ? undefined : await nextBeat(host, sandbox, identity, progress, clock);

  if (moved) return { progress: moved, verdict: { kind: 'reported', progress: moved, at: now() } };

  // A deleted sandbox answers a read like a missing file, so ask before calling the command silent.
  if (await sandboxDeleted(host, sandbox.id)) return { progress: null, verdict: { kind: 'sandbox_deleted' } };

  // Before giving up, stop a supervisor that is merely slow or has not started yet.
  await writeCancelMarker(sandbox, identity);

  return { progress, verdict: { kind: 'silent' } };
}

async function reconcileCommand(
  host: ToolHost,
  sandbox: Sandbox,
  operation: CommandOperation,
  limits: ProgressLimits,
  reachedAt: number,
  clock?: Clock.Clock,
): Promise<{ operation: CommandOperation; progress: ShellProgress | null }> {
  if (!isOpen(operation)) return { operation, progress: lastReport(host, operation) ?? null };
  const prove = operation.record.stoppedBy ? 'never' : 'silence';
  const seen = await look(host, sandbox, operation.record, limits, { reachedAt, prove, clock });

  if (seen.verdict.kind === 'waiting') return { operation, progress: seen.progress };

  return {
    // Kept beside the record, which holds only a tail: the end stays readable if the sandbox loses /tmp.
    operation: moveCommand(
      host,
      operation.call,
      seen.verdict,
      seen.progress?.kind === 'exited' ? seen.progress : undefined,
    ),
    progress: seen.progress,
  };
}

/**
 * Polls the command until it leaves its open states. Fails only when a deadline was given and passes first. With
 * `ended`, for a command sent just now, it first waits, and looks as soon as that resolves.
 */
export function pollCommand(
  host: ToolHost,
  sandbox: Sandbox,
  initial: CommandOperation,
  options: {
    every: Duration.Input;
    ended?: Promise<void>;
    deadline?: Duration.Input;
    limits?: ProgressLimits;
    onProgress?: (progress: ShellProgress) => void;
  },
) {
  let operation = initial;
  // When this poll last reached the sandbox after a failed read, or first tried to.
  let reachedAt: number | undefined;
  let { ended } = options;
  let waits = ended !== undefined;

  const pause = Effect.suspend(() => {
    if (!waits) {
      waits = true;

      return Effect.void;
    }

    const spaced = Effect.sleep(options.every);
    const ending = ended;

    if (!ending) return spaced;

    // Heard once: a command still open after its connection dropped is polled like any other.
    const heard = Effect.promise(() => ending).pipe(
      Effect.map(() => {
        ended = undefined;
      }),
    );

    return Effect.raceFirst(spaced, heard);
  });

  const read = Effect.clockWith((clock) =>
    Effect.tryPromise(async () => {
      reachedAt ??= clock.currentTimeMillisUnsafe();
      let result: Awaited<ReturnType<typeof reconcileCommand>>;

      try {
        result = await reconcileCommand(
          host,
          sandbox,
          operation,
          options.limits ?? watchingLimits(host.env),
          reachedAt,
          clock,
        );
      } catch (error) {
        reachedAt = undefined;
        throw error;
      }

      operation = result.operation;

      if (result.progress) options.onProgress?.(result.progress);

      return result;
    }),
  ).pipe(Effect.retry({ schedule: READ_BACKOFF }));

  const poll = pause.pipe(Effect.andThen(read), Effect.repeat({ while: (result) => isOpen(result.operation) }));

  return options.deadline === undefined ? poll : poll.pipe(Effect.timeout(options.deadline));
}
