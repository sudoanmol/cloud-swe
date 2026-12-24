import { Effect } from 'effect';

import { encode } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import type { Diagnostic } from '../harness/entries.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { ToolCallContext } from '../harness/tools.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { hasUnresolvedCommands } from './interrupt.ts';
import { CommandOperation, logCommand, moveCommand, pollCommand, readCommand, saveCommand } from './records.ts';
import { lostReason, prepared, UNRESOLVED } from './state.ts';
import { ShellInput, type ShellProgress, supervisorCommand } from './supervisor.ts';

/** How a command ended: what its supervisor last reported, or why nobody knows. `progress` is the last report seen. */
export type CommandEnd =
  | { progress: Extract<ShellProgress, { kind: 'exited' }>; failure?: undefined }
  | { progress: ShellProgress | undefined; failure: string };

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
  // Cancelled, or the server is stopping. With no record, the call that runs again after a restart starts fresh.
  call.signal.throwIfAborted();

  const operation = CommandOperation.parse({
    record: prepared({ workspaceId: sandbox.id, operationId: crypto.randomUUID() }, Date.now()),
    call: call.ref,
    messageOperationId: call.operationId,
    runId: call.runId,
    startedAt: new Date().toISOString(),
    intent,
  });

  saveCommand(host.store, operation);
  logCommand({ ...operation, chat: host.store.id, run: call.runId, kind: 'call' });
  host.reconciler.watch();

  return { operation, envPath };
}

/**
 * Runs a tool call's command to its end. The call that comes again after a restart finds the job it started and waits
 * for that: the command itself is never sent twice. Throws only when the call is aborted.
 */
export async function runCommand(
  host: ToolHost,
  sandbox: Sandbox,
  input: ShellInput,
  call: ToolCallContext,
  { warn, onProgress }: Watch,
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
      const command = supervisorCommand(operation.record.identity, input, saved.envPath);
      const listener = { ended: heard.resolve, signal: connection.signal };
      await sandbox.dispatch(command, AbortSignal.timeout(5000), listener);
    } catch {
      // A failed receipt does not mean dispatch failed. Inspect this UUID; never resend the shell command.
      heard.resolve();
    }
  }

  let last: ShellProgress | undefined;

  try {
    const { operation: settled, progress } = await Effect.runPromise(
      pollCommand(host, sandbox, operation, {
        every: '500 millis',
        ended,
        // A command without a timeout runs until it exits or its heartbeat stops.
        deadline: input.timeoutSeconds === undefined ? undefined : input.timeoutSeconds * 1000 + 15_000,
        onProgress(seen) {
          last = seen;
          onProgress(seen);
        },
      }),
      { signal: call.signal },
    );

    if (progress?.kind === 'exited') return { progress };

    return { progress: last, failure: settled.record.kind === 'lost' ? lostReason(settled.record) : UNRESOLVED };
  } catch (error) {
    // Aborted, the command is still known: a cancel marks the record itself (interrupt.ts), and after a stop of the
    // server the call that runs again finds the job.
    if (call.signal.aborted) throw error;
    moveCommand(host, call.ref, { kind: 'unresolved' });

    return { progress: last, failure: UNRESOLVED };
  } finally {
    connection.abort();
  }
}
