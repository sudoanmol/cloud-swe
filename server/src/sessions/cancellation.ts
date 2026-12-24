import { type CancelRunRequest, CancelRunResponse } from '@cloud-swe/protocol';

import { interruptCommands } from '../commands/interrupt.ts';
import { sameRequest } from '../db/state.ts';
import type { Input } from '../harness/inputs.ts';
import { CancelOperation } from '../harness/session-store.ts';
import { closeTask, subagents } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, logFault, type Result, success } from '../lib/errors.ts';
import { type RunHost, runState } from './run-state.ts';
import type { SessionHost } from './session-host.ts';

/** The messages a cancellation of the run `runId` ends: a waiting one alone, or the run with everything behind it. */
export function cancellationScope(host: RunHost, conversation: number, runId: string): Input[] | undefined {
  const { inputs } = host;
  const running = inputs.running(conversation);
  const queued = inputs.queued(conversation);
  const waiting = queued.find((input) => input.runId === runId);

  if (waiting) return [waiting];
  if (running.some((input) => input.runId === runId)) return [...running, ...queued];
  // The run has ended, but a command of it may still be going on, or its subagents.
  const run = runState(host, conversation);
  let ended: Input | undefined;
  if (run.kind === 'uncertain' && run.runId === runId) ended = inputs.find(run.operationId);
  if (run.kind === 'waiting' && run.runId === runId) ended = inputs.lastPlaced(conversation);

  return ended && [ended, ...running, ...queued];
}

/**
 * Saves a cancellation, or finds the one the operation ID names, as one write. The messages waiting end with it, and with
 * a run its subagents, or their reports would start it again. A new one is for the session's active conversation; a repeat
 * is the same only in the one it was first sent to.
 */
export function admitCancellation(
  host: RunHost & Pick<ToolHost, 'threads' | 'transcript'>,
  conversation: number,
  request: CancelRunRequest,
): Result<CancelOperation> {
  const { store, inputs, transcript } = host;

  return store.transaction((): Result<CancelOperation> => {
    const { operationId, runId } = request;
    const saved = store.cancellation(operationId);

    if (saved) {
      const isSame =
        saved.receipt.conversationId === String(conversation) &&
        sameRequest(saved.request, CancelOperation.shape.request.parse(request));

      return isSame ? success(saved) : failure('operation_conflict');
    }

    if (store.operationKind(operationId) || inputs.find(operationId)) return failure('operation_conflict');
    if (store.requireSession().conversationId !== conversation) return failure('conversation_not_active');
    const scope = cancellationScope(host, conversation, runId);

    if (!scope) return failure('run_not_active');
    const queued = scope.filter(({ status }) => status === 'queued');

    const operation = CancelOperation.parse({
      request,
      messageOperationIds: scope.map((input) => input.operationId),
      receipt: {
        operationId,
        sessionId: store.id,
        conversationId: String(conversation),
        runId,
        // Only what the person typed goes back to the editor; an answer or a request's outcome is not theirs to resend.
        restoredMessages: queued
          .filter(({ system }) => !system)
          .map(({ operationId, mode, text, attachments }) => ({
            operationId,
            mode,
            text,
            ...(attachments.length > 0 && { attachments: attachments.map(({ id }) => id) }),
          })),
        action: 'cancel_run',
        status: 'accepted',
        acceptedAt: new Date().toISOString(),
      },
      state: 'prepared',
    } satisfies Record<keyof CancelOperation, unknown>);

    store.saveCancellation(conversation, operation);
    inputs.settle(queued, 'cancelled');

    // The agent still needs a withdrawn answer or outcome, and what the server had to tell it, but must not start again
    // for them.
    for (const { system, text, notice } of queued)
      for (const kept of [notice, system ? text : null])
        if (kept !== null)
          transcript.append(conversation, { kind: 'notice', notice: { text: kept, source: 'withdrawn' } });

    if (scope.length > queued.length) dismissSubagents(host);

    return success(operation);
  });
}

/**
 * Stops the subagents that are at work on a task of the session's, and takes back the reports it hasn't read. Only those
 * made since `since`, if it is given. Returns the ones it hears no more of. Called inside a transaction.
 */
export function stopSubagents({ store, threads }: Pick<ToolHost, 'store' | 'threads'>, since?: string): string[] {
  return subagents(store.db, store.id, since).flatMap((child) => {
    if (child.owesReport) threads.stop(child.id);

    // One the person talks to directly goes on.
    return closeTask(store.db, child) || child.owesReport ? [child.id] : [];
  });
}

/** Stops the session's subagents with it, and tells its agent, which would wait for them. */
export function dismissSubagents(host: Pick<ToolHost, 'store' | 'threads' | 'transcript'>) {
  const stopped = stopSubagents(host);

  if (stopped.length === 0) return;
  const text = `The user stopped your work, and with it your subagents. No report comes from ${stopped.join(', ')}: \`thread_read\` shows how far they got.`;
  host.transcript.append(host.store.requireSession().conversationId, {
    kind: 'notice',
    notice: { text, source: 'withdrawn' },
  });
}

/** Stops the run a saved cancellation covers, and the commands it started. It can take as long as a tool takes to stop. */
export async function executeCancellation(
  host: SessionHost,
  conversation: number,
  operation: CancelOperation,
): Promise<Result<CancelRunResponse>> {
  const { store, inputs, runner } = host;
  const covers = (operationId: string) => operation.messageOperationIds.some((id) => id === operationId);

  try {
    if (inputs.running(conversation).some(({ operationId }) => covers(operationId))) await runner.cancel();
    const ended = await interruptCommands(host, 'user', ({ messageOperationId }) => covers(messageOperationId));

    if (!ended) return failure('cancel_unconfirmed');
  } catch (error) {
    logFault('Cancellation failed', error);

    return failure('cancel_unconfirmed');
  }

  store.saveCancellation(conversation, { ...operation, state: 'accepted' });

  return success(CancelRunResponse.parse(operation.receipt));
}
