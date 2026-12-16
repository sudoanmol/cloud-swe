/**
 * Path: server/src/sessions/messages.ts
 * Used by: server/src/sessions/{cancellation,projection,thread}.ts.
 * Purpose: Message admission through Pi inbox and receipt lookup, and the projection of native input state onto the session (pending inputs, run, failure).
 */

import {
  CancelRunResponse,
  OperationReceipt,
  PENDING_INPUTS_LIMIT,
  type Session,
  type SubmitMessageRequest,
} from '@cloud-swe/protocol';
import { NativeDetail } from '@cloud-swe/protocol/native';
import { MessageOperation } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { ConversationBusy, type Cursor, LiveDoc, type SubmissionRecord } from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { type ApiFailure, failure, type Result, success } from '../errors.ts';
import {
  acceptMessage,
  admitMessage,
  currentCancellation,
  currentMessageId,
  hasCancellation,
  hasRewind,
  readCancellation,
  readMessage,
  readNotice,
  withdrawMessage,
} from '../thread-store.ts';
import { messageInput, unmarkSent } from './attachments.ts';
import { failureFromDetail } from './failures.ts';
import { sameRequest } from './idempotency.ts';
import { isNotice, writeNotice } from './notice.ts';
import { requireConversation } from './pi.ts';

export type MessageHost = { storage: DurableObjectStorage; harness: PiHarness };

/** Pi's submission for a message, looked up in the conversation its receipt names. */
export async function nativeMessage(host: MessageHost, operation: MessageOperation) {
  const conversation = await requireConversation(host.harness, operation.receipt.conversationId);

  return (await host.harness.storage()).submissionByRequest(conversation.id, operation.request.operationId, BG);
}

export async function pendingMessages(host: MessageHost, conversationId: string) {
  return Promise.all(
    // A queued notice write shares Pi's request namespace but is not a message.
    (await host.harness.pending({ session: conversationId }))
      .filter((native) => !isNotice(native.operationId))
      .map(async (native) => {
        const operation = await readMessage(host.storage, native.operationId);

        if (!operation) throw new Error('Missing native message intent');

        return { operation, status: native.status };
      }),
  );
}

// Only model errors carry provider-derived text; every other settlement is our own fault to report, not a model failure.
function settledFailure(reason: string | undefined, detail: string | undefined) {
  if (reason === 'model_error') return failureFromDetail(detail);

  if (reason === 'no_model') return { code: 'internal', message: 'The configured model is not available' } as const;

  if (reason === 'stale') return { code: 'internal', message: 'The message was discarded before it ran' } as const;

  return { code: 'internal', message: 'The run ended because of an internal fault' } as const;
}

/** Whether Pi has a run going on the conversation, and the retry it waits on, read in one commit. */
async function liveRunState(host: MessageHost, conversationId: string) {
  const conversation = await requireConversation(host.harness, conversationId);

  return conversation.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversation.id);
    const retry = live.generation?.retry;

    // A document draft does not outlive its transaction.
    return { running: live.run !== undefined, retry: retry && { at: retry.at, error: retry.error } };
  }, BG);
}

/**
 * The conversation's message Pi placed last: the newest run's. Admission order is not run order, since a steer joins
 * the run going on while a follow-up admitted before it waits for the next, and a message taken back while it waited
 * was never placed, so it has no entry. Entry IDs only grow, so the highest one is the newest placed.
 */
async function lastPlaced(host: MessageHost, conversationId: string) {
  const conversation = await requireConversation(host.harness, conversationId);
  const storage = await host.harness.storage();
  let newest: SubmissionRecord | undefined;
  let cursor: Cursor | undefined;

  do {
    const page = await storage.scanSubmissions({ conversationId: conversation.id }, 100, cursor, BG);

    // A notice is a passive write, never a message.
    for (const item of page.items)
      if (item.type === 'input' && item.entry !== undefined && Number(item.entry) > Number(newest?.entry ?? -1))
        newest = item;

    cursor = page.next;
  } while (cursor);

  if (!newest) return undefined;
  const operation = newest.requestId === undefined ? undefined : await readMessage(host.storage, newest.requestId);

  if (!operation) throw new Error('Missing native message intent');

  return { operation, native: newest };
}

/** The conversation's run and its messages Pi has not settled. */
export async function messageState(
  host: MessageHost,
  conversationId: string,
): Promise<Pick<Session, 'run' | 'pending'>> {
  // A retry withdrawn as busy can clear the pointer; the run that ended before it still stands.
  const current = await currentMessageId(host.storage, conversationId);
  const last = current === undefined ? undefined : await readMessage(host.storage, current);

  if (current !== undefined && !last) throw new Error('Missing current message intent');
  const native = last && (await nativeMessage(host, last));
  const messages = await pendingMessages(host, conversationId);

  const pending = messages.map(({ operation, status }) => ({
    operationId: operation.request.operationId,
    runId: operation.receipt.runId,
    mode: operation.request.mode,
    status,
    text: operation.request.text,
    attachments: operation.request.attachments ?? [],
  }));

  if (last && !native)
    return {
      run: {
        kind: 'uncertain',
        runId: last.receipt.runId,
        operationId: last.request.operationId,
        reason: 'Message admission is unresolved; retry the original operation',
      },
      pending,
    };

  // Pi owns ordering. A queued steer may join the current generation; follow-ups wait for its end. A run that failed
  // leaves the inputs queued behind it waiting for the next one, so with no run they show the run that ended.
  const live = await liveRunState(host, conversationId);
  const active = messages.find((message) => message.status !== 'queued') ?? (live.running ? messages[0] : undefined);

  if (active) {
    const runId = active.operation.receipt.runId;
    const cancellation = await currentCancellation(host.storage, conversationId);

    if (
      cancellation &&
      (cancellation.receipt.runId === runId ||
        messages.some(
          (message) =>
            cancellation.messageOperationIds.includes(message.operation.request.operationId) &&
            message.status !== 'queued',
        ))
    )
      return { run: { kind: 'cancelling', runId }, pending };

    const { retry } = live;

    if (retry)
      return {
        run: {
          kind: 'retrying',
          runId,
          ...failureFromDetail(retry.error),
          nextAttemptAt: new Date(retry.at).toISOString(),
        },
        pending,
      };

    return { run: { kind: 'running', runId }, pending };
  }

  // The newest admitted message may never have run, or may have run before one admitted earlier.
  const ended = await lastPlaced(host, conversationId);

  if (!ended) return { run: { kind: 'idle' }, pending };
  const { runId } = ended.operation.receipt;

  if (ended.native.status === 'done') return { run: { kind: 'completed', runId }, pending };

  if (ended.native.status === 'unanswered')
    return {
      run:
        ended.native.reason === 'aborted'
          ? { kind: 'cancelled', runId }
          : {
              kind: 'failed',
              runId,
              ...settledFailure(ended.native.reason, NativeDetail.parse(ended.native.detail)),
            },
      pending,
    };

  // Native admission and the pending scan are separate committed reads; a transition can fall between them.
  return { run: { kind: 'running', runId }, pending };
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
    (await host.harness.session(session.activeConversationId).busy());

  return busy ? failure('session_busy') : undefined;
}

type MessageInput = NonNullable<Awaited<ReturnType<typeof messageInput>>>;

/**
 * Takes back a prepared message Pi never placed. Its images wait as unsent uploads again instead of staying for the
 * session's life. They are unmarked first: a crash in between leaves the intent, whose next attempt marks them again.
 */
async function refuseMessage(storage: DurableObjectStorage, operation: MessageOperation, previous: string | undefined) {
  await unmarkSent(storage, operation.marked ?? []);
  await withdrawMessage(storage, operation, previous);
}

/**
 * Dispatches a prepared intent to Pi and marks it accepted, or withdraws it on a definitive refusal. `built` is the
 * input of a message admitted in this same call; an intent from an earlier call has its input built again.
 */
async function dispatchPrepared(
  host: MessageHost,
  conversationId: string,
  operation: MessageOperation,
  previousMessage: string | undefined,
  built?: MessageInput,
): Promise<Result<OperationReceipt>> {
  const input = built ?? (await messageInput(host, operation.request, !operation.system));

  if (!input) {
    // An admitted message whose upload is gone since must not stay unresolved and hold the session.
    await refuseMessage(host.storage, operation, previousMessage);

    return failure('attachment_not_found');
  }

  try {
    // The write is idempotent by its own request ID, so a retry never delivers the notice twice.
    if (operation.notice)
      await writeNotice(host.harness, conversationId, operation.request.operationId, operation.notice);

    await host.harness.submit(input.content, {
      session: conversationId,
      operationId: operation.request.operationId,
      whenBusy: operation.request.mode,
      entry: input.entry,
    });
  } catch (error) {
    if (error instanceof ConversationBusy) {
      await refuseMessage(host.storage, operation, previousMessage);

      return failure('session_busy');
    }

    // Pi may have committed admission before its receipt was lost.
    return failure('message_unconfirmed');
  }

  await acceptMessage(host.storage, operation);

  return success(OperationReceipt.parse(operation.receipt));
}

/**
 * Finishes a prepared message left unresolved by a crash before Pi received it, so a client that lost the original
 * request cannot wedge the session for good. Skips `skipOperationId` so a retry of that same operation runs through
 * its normal idempotency and conflict checks.
 */
export async function resolveUnresolvedMessage(
  host: MessageHost,
  conversationId: string,
  modelReady: boolean,
  skipOperationId?: string,
): Promise<void> {
  const current = await currentMessageId(host.storage, conversationId);

  if (current === undefined || current === skipOperationId) return;
  const operation = await readMessage(host.storage, current);

  if (!operation || operation.state === 'accepted') return;

  if (await nativeMessage(host, operation)) {
    await acceptMessage(host.storage, operation);

    return;
  }

  if (!modelReady) return;
  const previous = (await pendingMessages(host, conversationId)).at(-1)?.operation.request.operationId;
  await dispatchPrepared(host, conversationId, operation, previous);
}

/** The conflict for a message whose operation ID a cancellation or rewind already took: a storage read only. */
export async function operationTaken(storage: DurableObjectStorage, id: string): Promise<ApiFailure | undefined> {
  const taken = (await hasCancellation(storage, id)) || (await hasRewind(storage, id));

  return taken ? failure('operation_conflict') : undefined;
}

/**
 * Called under the Thread's admission gate; the client connection does not own Pi's run. A new message goes only to the
 * session's active conversation. A retry is the same request only for the conversation it was admitted to.
 */
export async function submitMessage(
  host: MessageHost,
  session: Session,
  conversationId: string,
  request: SubmitMessageRequest,
  modelReady: boolean,
  system?: true,
): Promise<Result<OperationReceipt>> {
  const taken = await operationTaken(host.storage, request.operationId);

  if (taken) return taken;
  const previousMessage = await currentMessageId(host.storage, conversationId);
  let operation = await readMessage(host.storage, request.operationId);

  if (operation) {
    if (
      operation.receipt.conversationId !== conversationId ||
      !sameRequest(operation.request, MessageOperation.shape.request.parse(request))
    ) {
      return failure('operation_conflict');
    }

    // A crash may leave the application receipt pending after Pi already admitted it.
    if (operation.state === 'accepted' || (await nativeMessage(host, operation))) {
      await acceptMessage(host.storage, operation);

      return success(OperationReceipt.parse(operation.receipt));
    }
  }

  if (!operation && conversationId !== session.activeConversationId) return failure('conversation_not_active');

  if (!modelReady) return failure('model_unavailable');
  let input: MessageInput | undefined;

  if (!operation) {
    const refused = await admissionRefusal(host, session, request);

    if (refused) return refused;

    // Built before the intent is written, so a message whose upload is missing leaves no intent behind.
    input = await messageInput(host, request, !system);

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
      notice: await readNotice(host.storage),
      system,
      marked: input.marked,
    });
    await admitMessage(host.storage, operation);
  }

  return dispatchPrepared(host, conversationId, operation, previousMessage, input);
}

/** The receipt of a message or cancellation in any conversation of the session. */
export async function messageReceipt(
  host: MessageHost,
  id: string,
): Promise<Result<OperationReceipt | CancelRunResponse>> {
  const operation = await readMessage(host.storage, id);

  if (!operation) {
    const cancellation = await readCancellation(host.storage, id);

    if (!cancellation) return failure('operation_not_found');

    if (cancellation.state !== 'accepted') return failure('cancel_unconfirmed');

    return success(CancelRunResponse.parse(cancellation.receipt));
  }

  if (operation.state !== 'accepted' && !(await nativeMessage(host, operation))) return failure('message_unconfirmed');

  return success(OperationReceipt.parse(operation.receipt));
}
