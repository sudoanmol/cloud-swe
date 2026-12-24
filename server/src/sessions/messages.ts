import {
  CancelRunResponse,
  OperationReceipt,
  PENDING_INPUTS_LIMIT,
  RunId,
  sessionTitle,
  type SubmitMessageRequest,
} from '@cloud-swe/protocol';

import { sameRequest } from '../db/state.ts';
import type { Input } from '../harness/inputs.ts';
import { type Delivery, take } from '../harness/threads.ts';
import { type ApiFailure, failure, type Result, success } from '../lib/errors.ts';
import { redactSecrets } from '../lib/redact.ts';
import { runState } from './run-state.ts';
import type { SessionHost } from './session-host.ts';

type Host = Pick<SessionHost, 'store' | 'inputs'>;

const receiptOf = ({ store }: Host, input: Input) =>
  OperationReceipt.parse({
    operationId: input.operationId,
    sessionId: store.id,
    conversationId: String(input.conversationId),
    runId: input.runId,
    action: 'submit_message',
    status: 'accepted',
    acceptedAt: input.createdAt,
  });

/** What an operation ID that was used before answers: the receipt for the same request, or a conflict. */
export function repeatedMessage(
  host: Host,
  conversation: number,
  { operationId, mode, text, attachments = [] }: SubmitMessageRequest,
): Result<OperationReceipt> | undefined {
  if (host.store.operationKind(operationId)) return failure('operation_conflict');
  const input = host.inputs.find(operationId);

  if (!input) return undefined;

  const isSame =
    input.conversationId === conversation &&
    sameRequest(
      { mode, text, attachments },
      { mode: input.mode, text: input.text, attachments: input.attachments.map(({ id }) => id) },
    );

  return isSame ? success(receiptOf(host, input)) : failure('operation_conflict');
}

/** Why the conversation can't take a new message now, if it can't. */
function refusal(host: SessionHost, conversation: number, { mode }: SubmitMessageRequest): ApiFailure | undefined {
  const { store, inputs } = host;

  if (store.requireSession().conversationId !== conversation) return failure('conversation_not_active');
  const running = inputs.running(conversation);

  if (running.length + inputs.queued(conversation).length >= PENDING_INPUTS_LIMIT) return failure('input_queue_full');
  const { kind } = runState(host, conversation);

  if (kind === 'uncertain' || kind === 'cancelling') return failure('session_settling');

  return mode === 'reject' && running.length > 0 ? failure('session_busy') : undefined;
}

type Admitted = { receipt: OperationReceipt; replay: boolean };

/** Who a message is from: the person, the server on their behalf, such as an answer to a question, or another chat. */
export type Sender = 'person' | 'server' | Delivery;

/** Takes a message in, as one write: it is saved whole or refused, and from then on the runner sees to it. */
export function admitMessage(
  host: SessionHost,
  conversation: number,
  request: SubmitMessageRequest,
  sender: Sender,
): Result<Admitted> {
  const { store, inputs, attachments } = host;
  const system = sender !== 'person';
  const delivery = typeof sender === 'object' ? sender : undefined;

  return store.transaction((): Result<Admitted> => {
    if (!store.session()) return failure('session_not_found');
    const repeated = repeatedMessage(host, conversation, request);

    if (repeated) return repeated.ok ? success({ receipt: repeated.value, replay: true }) : repeated;
    const refused = refusal(host, conversation, request);

    if (refused) return refused;
    // It writes nothing when one of them is missing, so nothing has been written yet when this refuses.
    const images = attachments.markSent(request.attachments ?? []);

    if (!images) return failure('attachment_not_found');
    // A stop can have taken it back since it was looked up.
    if (delivery && !take(store.db, delivery)) return failure('operation_not_found');
    const { operationId, mode, text } = request;

    const input = inputs.add(conversation, {
      operationId,
      runId: RunId.parse(crypto.randomUUID()),
      mode,
      system,
      text,
      attachments: images,
      notice: store.takeNotice(),
      hops: delivery?.hops,
    });

    if (inputs.running(conversation).length === 0) inputs.placeNext(conversation);
    store.messageAdmitted({ operationId, title: sessionTitle(redactSecrets(text, host.secrets())), system });

    return success({ receipt: receiptOf(host, input), replay: false });
  });
}

/** The receipt of a message or cancellation in any conversation of the session. */
export function messageReceipt(host: Host, id: string): Result<OperationReceipt | CancelRunResponse> {
  const input = host.inputs.find(id);

  if (input) return success(receiptOf(host, input));
  const cancellation = host.store.cancellation(id);

  if (!cancellation) return failure('operation_not_found');

  return cancellation.state === 'accepted'
    ? success(CancelRunResponse.parse(cancellation.receipt))
    : failure('cancel_unconfirmed');
}
