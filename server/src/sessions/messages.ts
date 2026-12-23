import {
  CancelRunResponse,
  type ModelProvider,
  OperationReceipt,
  PENDING_INPUTS_LIMIT,
  type Session,
  type SubmitMessageRequest,
} from '@cloud-swe/protocol';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { ConversationBusy, LiveDoc } from '@earendil-works/pi-durable';

import type { LocalPiHarness } from '../core/pi-harness.ts';
import { NativeDetail } from '../core/pi-records.ts';
import { MessageOperation, type SessionStore } from '../core/session-store.ts';
import { sameRequest } from '../db/state.ts';
import type { Attachments } from '../images/attachments.ts';
import { type MessageInput, messageInput } from '../images/image-refs.ts';
import { type ApiFailure, failure, type Result, success } from '../lib/errors.ts';
import { failureFromDetail } from './failures.ts';
import { writeNotice } from './notice.ts';

type Stored = { store: SessionStore; harness: LocalPiHarness };

export type MessageHost = Stored & { attachments: Attachments };

/** Pi's submission for a message, looked up in the conversation its receipt names. */
export const nativeMessage = ({ harness }: Pick<Stored, 'harness'>, { receipt, request }: MessageOperation) =>
  harness.submission(receipt.conversationId, request.operationId);

export async function pendingMessages({ store, harness }: Stored, conversationId: string) {
  const native = await harness.pending(conversationId);

  return native.map(({ operationId, status }) => ({ operation: store.requireMessage(operationId), status }));
}

// Only model errors carry provider-derived text; every other settlement is our own fault to report, not a model failure.
function settledFailure(reason: string | undefined, detail: string | undefined) {
  if (reason === 'model_error') return failureFromDetail(detail);
  if (reason === 'no_model') return { code: 'internal', message: 'The configured model is not available' } as const;
  if (reason === 'stale') return { code: 'internal', message: 'The message was discarded before it ran' } as const;

  return { code: 'internal', message: 'The run ended because of an internal fault' } as const;
}

/** Whether Pi has a run going on the conversation, and the retry it waits on, read in one commit. */
async function liveRunState(harness: LocalPiHarness, conversationId: string) {
  const conversation = await harness.requireConversation(conversationId);

  return conversation.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversation.id);
    const retry = live.generation?.retry;

    // A document draft does not outlive its transaction.
    return { running: live.run !== undefined, retry: retry && { at: retry.at, error: retry.error } };
  }, BG);
}

/** The conversation's run, given its messages Pi has not settled. */
async function runState(
  { store, harness }: Stored,
  conversationId: string,
  messages: Awaited<ReturnType<typeof pendingMessages>>,
): Promise<Session['run']> {
  // Pi owns ordering. A queued steer may join the current generation; follow-ups wait for its end. A run that failed
  // leaves the inputs queued behind it waiting for the next one, so with no run they show the run that ended.
  const live = await liveRunState(harness, conversationId);
  const active = messages.find((message) => message.status !== 'queued') ?? (live.running ? messages[0] : undefined);

  if (active) {
    const runId = active.operation.receipt.runId;
    const cancellation = store.currentCancellation(conversationId);

    if (
      cancellation &&
      (cancellation.receipt.runId === runId ||
        messages.some(
          (message) =>
            cancellation.messageOperationIds.includes(message.operation.request.operationId) &&
            message.status !== 'queued',
        ))
    )
      return { kind: 'cancelling', runId };

    const { retry } = live;

    return retry
      ? {
          kind: 'retrying',
          runId,
          ...failureFromDetail(retry.error),
          nextAttemptAt: new Date(retry.at).toISOString(),
        }
      : { kind: 'running', runId };
  }

  // The newest admitted message may never have run, or may have run before one admitted earlier.
  const ended = await harness.lastPlaced(conversationId);

  if (!ended) return { kind: 'idle' };

  if (ended.requestId === undefined) throw new Error('Pi holds an input the session never sent');
  const { runId } = store.requireMessage(ended.requestId).receipt;

  if (ended.status === 'done') return { kind: 'completed', runId };

  if (ended.status === 'unanswered')
    return ended.reason === 'aborted'
      ? { kind: 'cancelled', runId }
      : { kind: 'failed', runId, ...settledFailure(ended.reason, NativeDetail.parse(ended.detail)) };

  // Native admission and the pending scan are separate committed reads; a transition can fall between them.
  return { kind: 'running', runId };
}

/** The conversation's run and its messages Pi has not settled. */
export async function messageState(host: Stored, conversationId: string): Promise<Pick<Session, 'run' | 'pending'>> {
  const last = host.store.currentMessage(conversationId);
  const unresolved = last && !(await nativeMessage(host, last));
  const messages = await pendingMessages(host, conversationId);

  return {
    run: unresolved
      ? {
          kind: 'uncertain',
          runId: last.receipt.runId,
          operationId: last.request.operationId,
          reason: 'Message admission is unresolved; retry the original operation',
        }
      : await runState(host, conversationId, messages),
    pending: messages.map(({ operation: { request, receipt }, status }) => ({
      operationId: request.operationId,
      runId: receipt.runId,
      mode: request.mode,
      status,
      text: request.text,
      attachments: request.attachments ?? [],
    })),
  };
}

/** Why the active conversation can't take a new message now, if it can't. */
async function admissionRefusal(
  host: MessageHost,
  session: Session,
  request: SubmitMessageRequest,
): Promise<ApiFailure | undefined> {
  if (session.pending.length >= PENDING_INPUTS_LIMIT) return failure('input_queue_full');
  if (session.run.kind === 'uncertain' || session.run.kind === 'cancelling') return failure('session_settling');
  if (request.mode !== 'reject') return undefined;

  const busy =
    session.run.kind === 'running' ||
    session.run.kind === 'retrying' ||
    (await host.harness.busy(session.activeConversationId));

  return busy ? failure('session_busy') : undefined;
}

/**
 * Takes back a prepared message Pi never placed. Its images wait as unsent uploads again instead of staying for the
 * session's life. They are unmarked first: a crash in between leaves the intent, whose next attempt marks them again.
 */
async function refuseMessage({ store, attachments }: MessageHost, { request, marked = [] }: MessageOperation) {
  await attachments.unmarkSent(marked);
  store.withdrawMessage(request.operationId);
}

/**
 * Dispatches a prepared intent to Pi and marks it accepted, or withdraws it on a definitive refusal. `built` is the
 * input of a message admitted in this same call; an intent from an earlier call has its input built again.
 */
async function dispatchPrepared(
  host: MessageHost,
  conversationId: string,
  operation: MessageOperation,
  built?: MessageInput,
): Promise<Result<OperationReceipt>> {
  const input = built ?? messageInput(host.attachments, operation.request, !operation.system);

  if (!input) {
    // An admitted message whose upload is gone since must not stay unresolved and hold the session.
    await refuseMessage(host, operation);

    return failure('attachment_not_found');
  }

  try {
    // The write is idempotent by its own request ID, so a retry never delivers the notice twice.
    if (operation.notice)
      await writeNotice(host.harness, conversationId, operation.request.operationId, operation.notice);

    await host.harness.submit(conversationId, input.content, {
      operationId: operation.request.operationId,
      whenBusy: operation.request.mode,
      entry: input.entry,
    });
  } catch (error) {
    if (error instanceof ConversationBusy) {
      await refuseMessage(host, operation);

      return failure('session_busy');
    }

    // Pi may have committed admission before its receipt was lost.
    return failure('message_unconfirmed');
  }

  host.store.acceptMessage(operation);

  return success(OperationReceipt.parse(operation.receipt));
}

/**
 * Finishes a message Pi never received, because of a crash or a restored backup, so a client that lost the original
 * request cannot wedge the session for good. Skips `skipOperationId` so a retry of that same operation runs through
 * its normal idempotency and conflict checks.
 */
export async function resolveUnresolvedMessage(
  host: MessageHost,
  conversationId: string,
  modelReady: boolean,
  skipOperationId: string,
): Promise<void> {
  const operation = host.store.currentMessage(conversationId);

  if (!operation || operation.request.operationId === skipOperationId) return;

  if (await nativeMessage(host, operation)) host.store.acceptMessage(operation);
  else if (modelReady) await dispatchPrepared(host, conversationId, operation);
}

/** The conflict for a message whose operation ID a cancellation or rewind already took. */
export function operationTaken(store: SessionStore, id: string): ApiFailure | undefined {
  const kind = store.operationKind(id);

  return kind && kind !== 'message' ? failure('operation_conflict') : undefined;
}

/**
 * Called under the session's admission lock; the client connection does not own Pi's run. A new message goes only to the
 * session's active conversation. A retry is the same request only for the conversation it was admitted to.
 */
export async function submitMessage(
  host: MessageHost,
  session: Session,
  conversationId: string,
  request: SubmitMessageRequest,
  model: Result<ModelProvider>,
  system?: true,
): Promise<Result<OperationReceipt>> {
  const { store } = host;
  const taken = operationTaken(store, request.operationId);

  if (taken) return taken;
  let operation = store.message(request.operationId);

  if (operation) {
    if (
      operation.receipt.conversationId !== conversationId ||
      !sameRequest(operation.request, MessageOperation.shape.request.parse(request))
    ) {
      return failure('operation_conflict');
    }

    // Pi is asked, whatever the receipt says: a crash can leave it pending for a message Pi has, and a restored backup
    // can hold it accepted for one Pi hasn't (deploy/backup.py). Pi takes each message once.
    if (await nativeMessage(host, operation)) {
      store.acceptMessage(operation);

      return success(OperationReceipt.parse(operation.receipt));
    }
  }

  if (!operation && conversationId !== session.activeConversationId) return failure('conversation_not_active');

  if (!model.ok) return model;
  let input: MessageInput | undefined;

  if (!operation) {
    const refused = await admissionRefusal(host, session, request);

    if (refused) return refused;

    // Built before the intent is written, so a message whose upload is missing leaves no intent behind.
    input = messageInput(host.attachments, request, !system);

    if (!input) return failure('attachment_not_found');

    operation = MessageOperation.parse({
      request,
      receipt: {
        operationId: request.operationId,
        sessionId: session.id,
        conversationId,
        runId: crypto.randomUUID(),
        action: 'submit_message',
        status: 'accepted',
        acceptedAt: new Date().toISOString(),
      },
      state: 'prepared',
      notice: store.notice(),
      system,
      marked: input.marked,
    });
    store.admitMessage(operation);
  }

  return dispatchPrepared(host, conversationId, operation, input);
}

/** The receipt of a message or cancellation in any conversation of the session. */
export async function messageReceipt(
  host: MessageHost,
  id: string,
): Promise<Result<OperationReceipt | CancelRunResponse>> {
  const operation = host.store.message(id);

  if (!operation) {
    const cancellation = host.store.cancellation(id);

    if (!cancellation) return failure('operation_not_found');

    if (cancellation.state !== 'accepted') return failure('cancel_unconfirmed');

    return success(CancelRunResponse.parse(cancellation.receipt));
  }

  if (operation.state !== 'accepted' && !(await nativeMessage(host, operation))) return failure('message_unconfirmed');

  return success(OperationReceipt.parse(operation.receipt));
}
