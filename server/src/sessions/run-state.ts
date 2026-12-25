import type { Session } from '@cloud-swe/protocol';

import { type CommandsHost, commandRunState } from '../commands/interrupt.ts';
import type { Inputs } from '../harness/inputs.ts';
import { thread, waitsFor } from '../harness/threads.ts';

export type RunHost = CommandsHost & { inputs: Inputs };

/** Whether a saved cancellation is stopping the conversation's run. */
function isCancelling({ store, inputs }: RunHost, conversation: number): boolean {
  const cancellation = store.currentCancellation(conversation);
  const covered = cancellation?.state === 'prepared' ? cancellation.messageOperationIds : [];

  return inputs.running(conversation).some(({ operationId }) => covered.includes(operationId));
}

function modelRun(host: RunHost, conversation: number): Session['run'] {
  const { inputs } = host;
  const [first] = inputs.running(conversation);

  if (first) {
    const { runId, retry, error } = first;

    if (isCancelling(host, conversation)) return { kind: 'cancelling', runId };

    return retry.at !== null && error
      ? { kind: 'retrying', runId, ...error, nextAttemptAt: retry.at }
      : { kind: 'running', runId };
  }

  // A run that failed leaves the messages behind it waiting. Until the next one starts, the run that ended is shown.
  const last = inputs.lastPlaced(conversation);

  if (!last) return { kind: 'idle' };
  const { runId, status, error } = last;

  if (status === 'cancelled') return { kind: 'cancelled', runId };
  const reason = waitsFor(host.store.db, host.store.id);

  if (status === 'failed') {
    if (!error) throw new Error('A failed run has no reason');

    return { kind: 'failed', runId, ...error, ...(reason && { for: reason }) };
  }

  return reason ? { kind: 'waiting', runId, for: reason } : { kind: 'completed', runId };
}

/** The conversation's run. A command that the sandbox can't account for comes first: every conversation shares it. */
export const runState = (host: RunHost, conversation: number): Session['run'] =>
  commandRunState(host) ?? modelRun(host, conversation);

/** Whether the chat works, or will again without anyone writing to it. */
export const isWorking = ({ store, inputs }: RunHost, conversation: number): boolean =>
  inputs.running(conversation).length > 0 ||
  inputs.queued(conversation).length > 0 ||
  waitsFor(store.db, store.id) !== undefined ||
  thread(store.db, store.id)?.owesReport === true;

/** The messages of the run going on and those waiting, in the order they were sent. */
export const pendingMessages = ({ inputs }: Pick<RunHost, 'inputs'>, conversation: number): Session['pending'] =>
  [...inputs.running(conversation), ...inputs.queued(conversation)]
    .toSorted((a, b) => a.id - b.id)
    .map(({ operationId, runId, mode, status, from, text, attachments }) => ({
      operationId,
      runId,
      mode,
      status: status === 'queued' ? 'queued' : 'running',
      from,
      text,
      attachments: attachments.map(({ id }) => id),
    }));

/** The conversation's compaction going on, and its newest one if that failed. */
export function compactionState(
  { inputs }: Pick<RunHost, 'inputs'>,
  conversation: number,
): Pick<Session, 'compaction' | 'compactionFailure'> {
  const running = inputs.compaction(conversation);
  const failed = inputs.compactionFailure(conversation);

  return {
    compaction: running
      ? {
          reason: running.reason,
          // A run waits for the summary.
          blocking: inputs.running(conversation).length > 0,
          attempt: running.retry.count + 1,
          ...(running.retry.at !== null && { nextAttemptAt: running.retry.at }),
        }
      : null,
    compactionFailure: failed?.error ? { reason: failed.reason, ...failed.error } : null,
  };
}
