/**
 * Path: server/src/sandbox/commands.ts
 * Used by: server/src/git/tools.ts, server/src/tools/registry.ts.
 * Purpose: Runs one bash call: saves its intent, dispatches the supervisor, polls it to an end state and returns the result to Pi.
 */

import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { CommandOperation, ShellInput, type ShellProgress } from '@cloud-swe/protocol/tools';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import {
  err,
  ExecutionError,
  ok,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from '@earendil-works/pi-durable/env';
import { Effect } from 'effect';

import { hasUnresolvedCommands } from './command-lifecycle.ts';
import { isOpen, markUncertain, pollCommand, readCommand, saveCommand, unresolvedReason } from './command-records.ts';
import { runBinding, type ToolHost } from './host.ts';
import { dispatchRemoteCommand } from './remote.ts';
import { commandPrefix, outputChunk, spilled, supervisorCommand } from './runner.ts';
import { syncSandbox } from './sync.ts';

type Prepared =
  | { kind: 'blocked' }
  | { kind: 'aborted' }
  | { kind: 'replay'; operation: CommandOperation }
  | { kind: 'fresh'; operation: CommandOperation; envPath: string | undefined };

async function prepare(
  host: ToolHost,
  workspace: WorkspaceRecord,
  api: ToolExecutionApi,
  input: ShellInput,
  signal: AbortSignal | undefined,
): Promise<Prepared> {
  const intent = JSON.stringify(input);
  const existing = readCommand(host.store, api.taskId);

  if (existing) {
    if (existing.intent !== intent || existing.toolCallId !== api.callId) throw new Error('Command intent changed');

    return { kind: 'replay', operation: existing };
  }

  if (await hasUnresolvedCommands(host)) return { kind: 'blocked' };

  const { inputId, parentToolCallId } = await runBinding(api);

  const messageOperationId = await host.harness.operationId(inputId);

  if (!messageOperationId) throw new Error('Missing native input binding');
  const message = host.store.requireMessage(messageOperationId);
  // Only a fresh command syncs: a replay reattaches to the job it already started. Synced before the record exists, so
  // a slow sync never counts as the command's silence.
  const envPath = await syncSandbox(host, workspace, api);

  // Cancelled, or the server is stopping. With no record, the call that Pi makes again after a restart starts fresh.
  if (signal?.aborted) return { kind: 'aborted' };

  const operation = CommandOperation.parse({
    record: {
      kind: 'prepared',
      identity: {
        workspaceId: workspace.id,
        operationId: crypto.randomUUID(),
      },
      cancelRequested: false,
      heartbeat: 0,
      lastSeenAt: Date.now(),
      output: '',
      outputBytes: 0,
    },
    nativeTaskId: api.taskId,
    toolCallId: api.callId,
    parentToolCallId,
    messageOperationId,
    runId: message.receipt.runId,
    intent,
  });

  saveCommand(host.store, operation);
  host.reconciler.watch();

  return { kind: 'fresh', operation, envPath };
}

/** Reports each new stretch of output to Pi, and the command's state to its details. */
function progressReporter(api: ToolExecutionApi, options: ShellExecOptions | undefined, context: Context) {
  // Pi clears a replayed tool's progress; rebuild it from the same remote job.
  const seen = { bytes: 0, newlines: 0 };

  return async (progress: ShellProgress) => {
    if (progress.outputBytes > seen.bytes) {
      const chunk = outputChunk(progress, seen, options?.window);
      const stream = 'stdout' as const;
      options?.onOutput?.(chunk.text, context, chunk.skipped ? { stream, skipped: chunk.skipped } : { stream });

      // Only without Pi's window: it can't be told what was left out, so say so.
      if (chunk.lost) {
        api.diagnostic({
          severity: 'warn',
          code: 'truncated',
          message: 'Remote output exceeded the retained window; full output is in the sandbox spill file',
        });
      }

      seen.bytes = progress.outputBytes;
      seen.newlines = progress.outputNewlines;
    }

    await api.details(
      { operationId: progress.identity.operationId, status: progress.kind, outputBytes: progress.outputBytes },
      context,
    );
  };
}

/** The result of an exited command, naming the spill file when the output passed Pi's thresholds. */
function exited(
  progress: Extract<ShellProgress, { kind: 'exited' }>,
  options: ShellExecOptions | undefined,
): Result<ShellExecResult, ExecutionError> {
  const spillPath = spilled(progress, options?.spill) ? commandPrefix(progress.identity) + '.log' : undefined;

  if (progress.termination === 'exit')
    return ok(spillPath ? { exitCode: progress.exitCode, spillPath } : { exitCode: progress.exitCode });

  const error = new ExecutionError(
    progress.termination === 'timeout' ? 'timeout' : 'aborted',
    'Remote command ' + progress.termination,
  );

  if (spillPath) error.spillPath = spillPath;

  return err(error);
}

export async function executeCommand(
  host: ToolHost,
  workspace: WorkspaceRecord,
  api: ToolExecutionApi,
  command: string | readonly string[],
  options: ShellExecOptions | undefined,
  context: Context,
): Promise<Result<ShellExecResult, ExecutionError>> {
  if (Array.isArray(command)) return err(new ExecutionError('spawn_error', 'Only bash string commands are supported'));

  const input = ShellInput.safeParse({
    command,
    cwd: options?.cwd,
    timeoutSeconds: options?.timeout,
  });

  if (!input.success) {
    const [issue] = input.error.issues;

    return err(new ExecutionError('spawn_error', `Invalid ${issue?.path.join('.') || 'command'}: ${issue?.message}`));
  }

  const prepared = await prepare(host, workspace, api, input.data, context.abortSignal);

  if (prepared.kind === 'blocked') return err(new ExecutionError('unknown', unresolvedReason));

  if (prepared.kind === 'aborted') return err(new ExecutionError('aborted', 'Command was not started'));
  const { operation } = prepared;

  if (prepared.kind === 'fresh') {
    try {
      await dispatchRemoteCommand(
        host.env,
        workspace,
        supervisorCommand(operation.record.identity, input.data, prepared.envPath),
        AbortSignal.timeout(5000),
      );
    } catch {
      // A failed receipt does not mean dispatch failed. Inspect this UUID; never resend the shell command.
    }
  }

  try {
    const { operation: settled, progress } = await Effect.runPromise(
      pollCommand(host, workspace, operation, {
        every: '500 millis',
        // A command without a timeout runs until it exits or its heartbeat stops.
        deadline: input.data.timeoutSeconds === undefined ? undefined : input.data.timeoutSeconds * 1000 + 15_000,
        onProgress: progressReporter(api, options, context),
      }),
      { signal: context.abortSignal },
    );

    if (settled.record.kind === 'lost') return err(new ExecutionError('unknown', settled.record.reason));

    if (progress?.kind !== 'exited' || isOpen(settled)) return err(new ExecutionError('unknown', unresolvedReason));

    return exited(progress, options);
  } catch {
    // Aborted, the command is still known: a cancel has marked the record itself (command-lifecycle.ts), and after a
    // stop of the server the replayed call finds the job again.
    if (!context.abortSignal?.aborted) markUncertain(host, operation);

    return err(new ExecutionError('unknown', unresolvedReason));
  }
}
