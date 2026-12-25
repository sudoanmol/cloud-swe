import { Effect } from 'effect';

import { encode } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import type { Diagnostic } from '../harness/entries.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { ToolCallContext } from '../harness/tools.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { handOver } from './background.ts';
import { hasUnresolvedCommands } from './interrupt.ts';
import {
  CommandOperation,
  lastReport,
  logCommand,
  moveCommand,
  pollCommand,
  readCommand,
  saveCommand,
} from './records.ts';
import { lostReason, prepared, UNRESOLVED } from './state.ts';
import { ShellInput, type ShellProgress, supervisorCommand } from './supervisor.ts';
import { awaitSteer } from './wakes.ts';

/** How a command ended: what its supervisor last reported, or why nobody knows. `progress` is the last report seen. */
export type CommandEnd =
  /** It takes long, and goes on as the background command of this ID. */
  | { progress: ShellProgress | undefined; handedOver: string; failure?: undefined }
  | { progress: Extract<ShellProgress, { kind: 'exited' }>; handedOver?: undefined; failure?: undefined }
  | { progress: ShellProgress | undefined; handedOver?: undefined; failure: string };

type Watch = { warn: (diagnostic: Diagnostic) => void; onProgress: (progress: ShellProgress) => void };

/** The call's command, saved but not started. Undefined when an unresolved one refuses it. */
async function prepare(
  host: ToolHost,
  sandbox: Sandbox,
  call: ToolCallContext,
  intent: string,
  warn: Watch['warn'],
): Promise<{ operation: CommandOperation; envPath: string | undefined } | undefined> {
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
    intent,
    handedOver: false,
  });

  saveCommand(host.store, operation);
  logCommand({ ...operation, chat: host.store.id, run: call.runId, kind: 'call' });
  host.reconciler.watch();

  return { operation, envPath };
}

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
 * of the person's waits for the call to return. The call that comes again after a restart finds the job it started and waits for that: the command itself is never sent twice. Throws only
 * when the call is aborted.
 */
export async function runCommand(
  host: ToolHost,
  sandbox: Sandbox,
  input: ShellInput,
  call: ToolCallContext,
  { waitMs, warn, onProgress }: Watch & { waitMs?: number },
): Promise<CommandEnd> {
  // Read back from a saved command, the input has its keys in the schema's order.
  const intent = encode(ShellInput, input);
  let operation = readCommand(host.store, call.ref);

  if (operation && operation.intent !== intent) throw new Error('Command intent changed');

  const connection = new AbortController();
  let ended: Promise<void> | undefined;

  if (!operation) {
    const saved = await prepare(host, sandbox, call, intent, warn);

    if (!saved) return { progress: undefined, failure: UNRESOLVED };
    operation = saved.operation;
    const heard = Promise.withResolvers<void>();
    ended = heard.promise;

    try {
      const command = supervisorCommand(sandbox, operation.record.identity, input, saved.envPath);
      const listener = { ended: heard.resolve, signal: connection.signal };
      await sandbox.dispatch(command, AbortSignal.timeout(5000), listener);
    } catch {
      // A failed receipt does not mean dispatch failed. Inspect this UUID; never resend the shell command.
      heard.resolve();
    }
  }

  // A command without a timeout runs until it exits or its heartbeat stops.
  const limitMs = input.timeoutSeconds === undefined ? Infinity : input.timeoutSeconds * 1000 + 15_000;
  let last: ShellProgress | undefined;

  const settling = pollCommand(host, sandbox, operation, {
    every: '500 millis',
    ended,
    deadline: Number.isFinite(limitMs) ? limitMs : undefined,
    onProgress(seen) {
      last = seen;
      onProgress(seen);
    },
  }).pipe(Effect.map((result) => result.operation));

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
