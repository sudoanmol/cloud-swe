import { Effect, Schedule } from 'effect';

import { decode, encode } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import type { Diagnostic } from '../harness/entries.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import type { ToolCallContext } from '../harness/tools.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { handOver } from './background.ts';
import {
  CommandOperation,
  isOpen,
  lastReport,
  logCommand,
  moveCommand,
  pollCommand,
  readCommand,
  sandboxDeleted,
  saveCommand,
} from './records.ts';
import type { Planned } from './shell-input.ts';
import { lostReason, prepared, UNRESOLVED } from './state.ts';
import { ShellInput, type ShellProgress, supervisorCommand } from './supervisor.ts';
import { hasUnresolvedCommands } from './unresolved.ts';
import { awaitSteer } from './wakes.ts';

/** How a command ended: what its supervisor last reported, or why nobody knows. `progress` is the last report seen. */
export type CommandEnd =
  /** It takes long, and goes on as the background command of this ID. */
  | { progress: ShellProgress | undefined; handedOver: string; failure?: undefined }
  | { progress: Extract<ShellProgress, { kind: 'exited' }>; handedOver?: undefined; failure?: undefined }
  | { progress: ShellProgress | undefined; handedOver?: undefined; failure: string };

type Watch = { warn: (diagnostic: Diagnostic) => void; onProgress: (progress: ShellProgress) => void };

/** A call's command. One that was found again has no sandbox yet, which may since sleep or be out of reach. */
type Started = { operation: CommandOperation; sandbox?: Sandbox; ended?: Promise<void> };

// Each try may ask the provider to wake the sandbox, so they get further apart than a poll's reads.
const WAKE_BACKOFF = Schedule.min([Schedule.exponential('500 millis'), Schedule.spaced('15 seconds')]);

/** Saves the call's command, then sends it. Undefined when an unresolved one refuses it. `connection` ends the hearing. */
async function start(
  host: ToolHost,
  { sandbox, input }: Planned,
  call: ToolCallContext,
  { warn, connection }: Pick<Watch, 'warn'> & { connection: AbortSignal },
): Promise<Started | undefined> {
  if (hasUnresolvedCommands(host)) return undefined;

  // Synced before the record exists, so a slow sync never counts as the command's silence.
  const envPath = await syncSandbox(host, sandbox, warn);
  await sandbox.connect?.(call.signal);
  // Cancelled, or the server is stopping. With no record, the call that runs again after a restart starts fresh.
  call.signal.throwIfAborted();

  const operation = CommandOperation.parse({
    record: prepared({ workspaceId: sandbox.id, operationId: crypto.randomUUID() }, Date.now()),
    call: call.ref,
    messageOperationId: call.operationId,
    runId: call.runId,
    startedAt: new Date().toISOString(),
    intent: encode(ShellInput, input),
    handedOver: false,
  });

  saveCommand(host.store, operation);
  logCommand({ ...operation, chat: host.store.id, run: call.runId, kind: 'call' });
  host.reconciler.watch();
  const heard = Promise.withResolvers<void>();

  try {
    const command = supervisorCommand(sandbox, operation.record.identity, input, envPath);
    await sandbox.dispatch(command, timeoutSignal(5000), { ended: heard.resolve, signal: connection });
  } catch {
    // A failed receipt does not mean dispatch failed. Inspect this UUID; never resend the shell command.
    heard.resolve();
  }

  return { operation, sandbox, ended: heard.promise };
}

/**
 * The sandbox of a command that was found again, asked for until it can be had: that it can't be reached or woken says
 * nothing about the command. Undefined once it is deleted.
 */
const sandboxOf = (host: ToolHost, { record }: CommandOperation) =>
  Effect.tryPromise(async (signal) => {
    try {
      return await toolWorkspace(host, signal);
    } catch (error) {
      if (await sandboxDeleted(host, record.identity.workspaceId)) return undefined;
      throw error;
    }
  }).pipe(Effect.retry({ schedule: WAKE_BACKOFF }));

/** What a command that is no longer waited for says to its call. `last` is what was last seen of it. */
function endOf(host: ToolHost, operation: CommandOperation, last?: ShellProgress): CommandEnd {
  const { record, handedOver } = operation;
  const report = lastReport(host, operation);

  if (handedOver) return { progress: report, handedOver: record.identity.operationId };
  if (report?.kind === 'exited') return { progress: report };

  return { progress: last, failure: record.kind === 'lost' ? lostReason(record) : UNRESOLVED };
}

/**
 * Runs a tool call's command to its end. With `waitMs` it goes on in the background after that time, or once a message
 * of the person's waits for the call to return. The call that comes again after a restart finds the job it started and
 * waits for that, also while its sandbox can't be reached: the command itself is never sent twice, and only the first
 * call asks for a `plan`. Throws only when the call is aborted, or the plan can't be made.
 */
export async function runCommand(
  host: ToolHost,
  plan: () => Promise<Planned>,
  call: ToolCallContext,
  { waitMs, warn, onProgress }: Watch & { waitMs?: number },
): Promise<CommandEnd> {
  const connection = new AbortController();
  const saved = readCommand(host.store, call.ref);

  const started: Started | undefined = saved
    ? { operation: saved }
    : await start(host, await plan(), call, { warn, connection: connection.signal });

  if (!started) return { progress: undefined, failure: UNRESOLVED };
  const { operation, sandbox, ended } = started;

  if (!isOpen(operation)) return endOf(host, operation);
  let last: ShellProgress | undefined;
  const { timeoutSeconds } = decode(ShellInput, operation.intent);

  const settling = (sandbox ? Effect.succeed(sandbox) : sandboxOf(host, operation)).pipe(
    Effect.andThen((reached) =>
      reached
        ? pollCommand(host, reached, operation, {
            every: '500 millis',
            ended,
            // Counted from when its sandbox is reached. A command without a timeout runs until it exits or its heartbeat stops.
            deadline: timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000 + host.env.COMMAND_GRACE_MS,
            onProgress(seen) {
              last = seen;
              onProgress(seen);
            },
          }).pipe(Effect.map((result) => result.operation))
        : Effect.sync(() => moveCommand(host, call.ref, { kind: 'sandbox_deleted' })),
    ),
  );

  const waited =
    waitMs === undefined
      ? settling
      : awaitSteer(host).pipe(
          Effect.timeoutOption(waitMs),
          Effect.map(() => handOver(host, call, last)),
          (over) => Effect.raceFirst(settling, over),
        );

  try {
    const settled = await Effect.runPromise(waited, { signal: call.signal });

    return endOf(host, settled, last);
  } catch (error) {
    // Aborted, the command is still known: a cancel marks the record itself (interrupt.ts), and after a stop of the
    // server the call that runs again finds the job.
    if (call.signal.aborted) throw error;

    return endOf(host, moveCommand(host, call.ref, { kind: 'unresolved' }), last);
  } finally {
    connection.abort();
  }
}
