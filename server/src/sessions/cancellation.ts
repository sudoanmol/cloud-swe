import { type CancelRunRequest, CancelRunResponse } from '@cloud-swe/protocol';

import { carryOutStops } from '../commands/background-requests.ts';
import { interruptCommands } from '../commands/interrupt.ts';
import { dismissCommands } from '../commands/wakes.ts';
import { sameRequest } from '../db/state.ts';
import type { Input } from '../harness/inputs.ts';
import { asRead, isPersons } from '../harness/said.ts';
import { CancelOperation } from '../harness/session-store.ts';
import { closeTask, isTaskedSince, subagents, taskEnded, type Thread, workOf } from '../harness/threads.ts';
import { through } from '../harness/tool-call.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, logFault, type Result, success } from '../lib/errors.ts';
import { type RunHost, runState } from './run-state.ts';
import type { SessionHost } from './session-host.ts';

type Dismissing = RunHost & Pick<ToolHost, 'threads' | 'transcript'>;

/** The messages a cancellation of the run `runId` ends: a waiting one alone, or the run with everything behind it. */
export function cancellationScope(host: RunHost, conversation: number, runId: string): Input[] | undefined {
  const { inputs } = host;
  const running = inputs.running(conversation);
  const queued = inputs.queued(conversation);
  const waiting = queued.find((input) => input.runId === runId);

  if (waiting) return [waiting];
  if (running.some((input) => input.runId === runId)) return [...running, ...queued];
  // The run has ended, but a command of it may still be going on, or what the chat waits for, also after it failed.
  const run = runState(host, conversation);
  let ended: Input | undefined;
  if (run.kind === 'uncertain' && run.runId === runId) ended = inputs.find(run.operationId);
  const isWaiting = run.kind === 'waiting' || (run.kind === 'failed' && run.for);
  if (isWaiting && run.runId === runId) ended = inputs.lastPlaced(conversation);

  return ended && [ended, ...running, ...queued];
}

/**
 * Saves a cancellation, or finds the one the operation ID names, as one write. The messages waiting end with it, and with
 * a run its subagents and the commands it is to be woken for, or they would start it again. A new one is for the session's active conversation; a repeat
 * is the same only in the one it was first sent to. One by the `parent` leaves what the person wrote: nobody would give
 * it back to them, so the agent goes on with it.
 */
export function admitCancellation(
  host: Dismissing,
  conversation: number,
  request: CancelRunRequest,
  by: 'person' | 'parent' = 'person',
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
    const scope = cancellationScope(host, conversation, runId)?.filter(
      (input) => by === 'person' || input.status !== 'queued' || !isPersons(input),
    );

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
        restoredMessages: queued.filter(isPersons).map(({ operationId, mode, text }) => ({ operationId, mode, text })),
        action: 'cancel_run',
        status: 'accepted',
        acceptedAt: new Date().toISOString(),
      },
      state: 'prepared',
    } satisfies Record<keyof CancelOperation, unknown>);

    store.saveCancellation(conversation, operation);
    inputs.settle(queued, 'cancelled');

    // The agent still needs a withdrawn answer or outcome, but must not start again for it.
    for (const input of queued)
      if (!isPersons(input))
        transcript.append(conversation, { kind: 'notice', notice: { text: asRead(input), source: 'withdrawn' } });

    if (scope.length > queued.length) dismissWork(host);

    return success(operation);
  });
}

/**
 * Stops the subagents that are at work on a task of the session's, and takes back the reports it hasn't read. Only those
 * whose task it gave them since `since`, if that is given. Returns the ones it hears no more of. Called inside a transaction.
 */
export function stopSubagents({ store, threads }: Pick<ToolHost, 'store' | 'threads'>, since?: string): Thread[] {
  return subagents(store.db, store.id).flatMap((child) => {
    if (since !== undefined && !isTaskedSince(store.db, child, since)) return [];
    if (child.owesReport) threads.stop(child.id);

    // One the person talks to directly goes on.
    return closeTask(store.db, child) || child.owesReport ? [child] : [];
  });
}

/** The ID that a text gives as an example of how to look at one of several. */
const oneOf = ([first = '…', ...others]: readonly string[]) => (others.length > 0 ? '…' : first);

/**
 * Ends what would start the session again after a stop: its subagents, and the commands it is to be woken for. Those a
 * call handed over are to stop, which `carryOutStops` does. The agent is told, or it would wait for them. So is
 * the parent of a subagent that only waited: no end of a run reports that. Called inside a transaction.
 */
export function dismissWork(host: Dismissing) {
  const { store, threads, transcript } = host;
  const stopped = stopSubagents(host);
  const commands = dismissCommands(host, { stops: true });

  const lost = [
    ...(stopped.length > 0
      ? [
          `No report comes from the subagents ${stopped.map(({ id }) => id).join(', ')}: ${through('thread_read', { session: oneOf(stopped.map(({ id }) => id)) })} shows how far they got.${stopped.map((child) => workOf(store.db, child)).join('')}`,
        ]
      : []),
    ...(commands.length > 0
      ? [
          `You are not woken for the background commands ${commands.join(', ')}: ${through('bash_output', { id: oneOf(commands) })} shows how they stand.`,
        ]
      : []),
  ];

  if (lost.length > 0)
    transcript.append(store.requireSession().conversationId, {
      kind: 'notice',
      notice: { text: `The user stopped your work. ${lost.join(' ')}`, source: 'withdrawn' },
    });

  const parent = taskEnded(host, lost.length > 0 ? { state: 'cancelled' } : undefined);
  if (parent) threads.arrived(parent);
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

    // Side by side, so that one that is stuck holds up no other. The caller publishes what became of them.
    const [ended] = await Promise.all([
      interruptCommands(host, 'user', ({ messageOperationId }) => covers(messageOperationId)),
      carryOutStops(host, () => {}),
    ]);

    if (!ended) return failure('cancel_unconfirmed');
  } catch (error) {
    logFault('Cancellation failed', error);

    return failure('cancel_unconfirmed');
  }

  store.saveCancellation(conversation, { ...operation, state: 'accepted' });

  const restoredMessages = operation.receipt.restoredMessages.map((message) => ({
    ...message,
    attachments: inputs.find(message.operationId)?.attachments,
  }));

  return success(CancelRunResponse.parse({ ...operation.receipt, restoredMessages }));
}
