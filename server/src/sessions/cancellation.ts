/**
 * Path: server/src/sessions/cancellation.ts
 * Used by: server/src/sessions/{subagent-host,thread}.ts.
 * Purpose: Admits and executes a cancellation: freezes the pending-input scope, aborts the bound Pi task, returns queued user text for the client to restore and keeps withdrawn server-written and agent messages as notices for the model.
 */

import { type CancelRunRequest, CancelRunResponse, type Thread } from '@cloud-swe/protocol';
import { CancelOperation } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { LiveDoc, type SubmissionId, type TaskId } from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { failure, logFault, type Result, success } from '../errors.ts';
import {
  admitCancellationIntent,
  currentMessageId,
  hasMessage,
  hasRewind,
  readCancellation,
  readMessage,
  writeCancellation,
} from '../thread-store.ts';
import { sameRequest } from './idempotency.ts';
import { type MessageHost, nativeMessage, pendingMessages } from './messages.ts';
import { writeNotice } from './notice.ts';
import { requireConversation } from './pi.ts';

type PendingMessage = Awaited<ReturnType<typeof pendingMessages>>[number];

/** A queued target is withdrawn alone; a placed one takes every pending input with it. */
export function cancellationScope(target: PendingMessage, pending: readonly PendingMessage[]): PendingMessage[] {
  if (target.status === 'queued') return [target];

  // An uncertain target settled natively, so it is not pending, yet it must still be interrupted.
  return pending.includes(target) ? [...pending] : [target, ...pending];
}

/**
 * What admitting a cancellation leads to: the receipt of one already accepted, or the intent to execute (new, or a
 * retry of one that did not finish).
 */
type Admitted = { kind: 'accepted'; receipt: CancelRunResponse } | { kind: 'execute'; operation: CancelOperation };

/**
 * Whether `runId` names a run of the thread that is over. Never an `uncertain` one: an admission Pi has not confirmed
 * is not cancelled, since its retry may still start the run.
 */
export const endedRun = (run: Thread['run'], runId: string) =>
  (run.kind === 'completed' || run.kind === 'cancelled' || run.kind === 'failed') && run.runId === runId;

/** The pending message of the run a cancellation names, or the settled one that still owns uncertain remote work. */
async function runTarget(
  host: MessageHost,
  thread: Thread,
  pending: readonly PendingMessage[],
  runId: string,
): Promise<PendingMessage | undefined> {
  const target = pending.find(({ operation }) => operation.receipt.runId === runId);

  if (target || thread.run.kind !== 'uncertain' || thread.run.runId !== runId) return target;
  const operation = await readMessage(host.storage, thread.run.operationId);

  // A settled native input may still own uncertain remote work. Never cancel unconfirmed admission.
  return operation && (await nativeMessage(host, operation)) ? { operation, status: 'running' } : undefined;
}

/**
 * A new cancellation targets the active conversation of `thread`, which owns `conversationId`; a retry is the same only in
 * the one it was admitted to.
 */
export async function admitCancellation(
  host: MessageHost,
  thread: Thread,
  conversationId: string,
  request: CancelRunRequest,
): Promise<Result<Admitted>> {
  const { storage } = host;

  if ((await hasMessage(storage, request.operationId)) || (await hasRewind(storage, request.operationId)))
    return failure('operation_conflict');

  const saved = await readCancellation(storage, request.operationId);

  if (saved) {
    if (
      saved.receipt.conversationId !== conversationId ||
      !sameRequest(saved.request, CancelOperation.shape.request.parse(request))
    )
      return failure('operation_conflict');

    return success<Admitted>(
      saved.state === 'accepted'
        ? { kind: 'accepted', receipt: CancelRunResponse.parse(saved.receipt) }
        : { kind: 'execute', operation: saved },
    );
  }

  if (conversationId !== thread.activeConversationId) return failure('conversation_not_active');

  const pending = await pendingMessages(host, conversationId);
  const target = await runTarget(host, thread, pending, request.runId);

  // With its subagents, a thread whose own run has ended still cancels: its part names the ended run's message, which
  // stops nothing, and theirs may.
  const ended = request.includeSubagents && endedRun(thread.run, request.runId);
  const last = target || !ended ? undefined : await currentMessageId(storage, conversationId);

  if (!target && last === undefined) return failure('run_not_active');

  const scope = target ? cancellationScope(target, pending) : [];
  const queued = scope.filter(({ status }) => status === 'queued').map(({ operation }) => operation);

  const operation = CancelOperation.parse({
    request,
    messageOperationIds: last === undefined ? scope.map(({ operation }) => operation.request.operationId) : [last],
    withdrawnSystemIds: queued.filter(({ source }) => source !== 'user').map(({ request }) => request.operationId),
    receipt: {
      operationId: request.operationId,
      sessionId: thread.sessionId,
      conversationId,
      runId: request.runId,
      // Only what the user typed goes back to the editor; an answer, a request's outcome or another agent's message is
      // not theirs to resend.
      restoredMessages: queued
        .filter(({ source }) => source === 'user')
        .map((operation) => ({
          operationId: operation.request.operationId,
          mode: operation.request.mode,
          text: operation.request.text,
          attachments: operation.request.attachments,
        })),
      action: 'cancel_run',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    },
    state: 'prepared',
  });

  await admitCancellationIntent(storage, operation);

  return success<Admitted>({ kind: 'execute', operation });
}

type AbortTarget = { kind: 'settled' } | { kind: 'queued'; id: SubmissionId } | { kind: 'running'; id: TaskId };

/** Re-resolve task handovers, but never abort whichever conversation happens to be current later. */
async function abortInput(harness: PiHarness, conversationId: string, operationId: string): Promise<void> {
  const pi = await harness.pi();
  const conversation = await requireConversation(harness, conversationId);

  for (let transition = 0; transition < 100; transition++) {
    const target = await pi.commit<AbortTarget>(async (tx) => {
      const input = await tx.submissionByRequest(conversation.id, operationId);

      if (!input || input.status === 'done' || input.status === 'unanswered') return { kind: 'settled' };

      if (input.status === 'queued') return { kind: 'queued', id: input.id };
      const live = await tx.doc(LiveDoc, conversation.id);

      if (!live.run?.inputs.includes(input.id)) throw new Error('Missing native run binding');

      return { kind: 'running', id: live.run.taskId };
    }, BG);

    if (target.kind === 'settled') return;

    if (target.kind === 'queued') {
      if ((await pi.abortSubmission(target.id, BG, conversation.id)) !== 'already_placed') return;
    } else {
      await pi.abortTask(target.id, BG);
      await pi.waitForTask(target.id, BG);
    }
  }

  throw new Error('Cancellation did not settle');
}

/**
 * No DO admission gate while joining model/tool interruption: I/O must be allowed to finish. `interrupt` stops the
 * remote commands; it is passed in because importing the sandbox runtime here would keep this module from loading in
 * plain Node, where cancellationScope is tested.
 */
export async function executeCancellation(
  host: MessageHost,
  operation: CancelOperation,
  interrupt: (messageIds: readonly string[]) => Promise<boolean>,
): Promise<Result<CancelRunResponse>> {
  const { storage, harness } = host;
  const { conversationId } = operation.receipt;
  let remoteStopped = false;

  try {
    // Withdraw queued inputs before aborting the active task, so no captured follow-up is stranded.
    for (const id of [...operation.messageOperationIds].reverse()) await abortInput(harness, conversationId, id);
    remoteStopped = await interrupt(operation.messageOperationIds);
  } catch (error) {
    if (error instanceof Error) logFault('Cancellation failed', error);

    return failure('cancel_unconfirmed');
  }

  if (!remoteStopped) return failure('cancel_unconfirmed');

  // The agent still needs a withdrawn answer, outcome or agent message, but must not start again for it. A passive write
  // keeps it in the conversation for the next run.
  for (const id of operation.withdrawnSystemIds) {
    const withdrawn = await readMessage(storage, id);

    if (withdrawn) await writeNotice(harness, conversationId, `withdrawn:${id}`, withdrawn.request.text);
  }

  // One that takes subagents with it is accepted only once each of them stopped (confirmCancellation).
  if (!operation.request.includeSubagents) await writeCancellation(storage, { ...operation, state: 'accepted' });

  return success(CancelRunResponse.parse(operation.receipt));
}

/** Accepts a cancellation that took its thread's subagents with it, once the thread and every one of them stopped. */
export async function confirmCancellation(storage: DurableObjectStorage, operationId: string) {
  const saved = await readCancellation(storage, operationId);

  if (saved && saved.state !== 'accepted') await writeCancellation(storage, { ...saved, state: 'accepted' });
}
