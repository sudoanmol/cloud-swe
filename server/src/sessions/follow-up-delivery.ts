/**
 * Path: server/src/sessions/follow-up-delivery.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: The Session DO's answers to questions and secret requests, and the durable job that delivers each outcome to the primary thread as a server-written message until it is admitted.
 */

import type { SubmitMessageRequest } from '@cloud-swe/protocol';
import type { AnswerSecretRequest } from '@cloud-swe/protocol/environments';
import type { AnswerQuestionRequest } from '@cloud-swe/protocol/interaction';

import type { Env } from '../env.ts';
import type { FollowUpHost } from '../follow-ups.ts';
import { PollingJob } from '../polling-job.ts';
import { primaryThread, readMessage, requireSession } from '../thread-store.ts';
import { answerQuestion, deliverAnswers } from '../tools/questions.ts';
import { answerSecretRequest, deliverSecretAnswers } from '../tools/secret-requests.ts';
import type { MessageOrigin } from './messages.ts';

/** Admits a message the way a client's is admitted; true when it was. */
type Admit = (conversationId: string, request: SubmitMessageRequest, origin: MessageOrigin) => Promise<boolean>;

/** `changed` tells connected clients that the requests changed, which Pi doesn't publish. */
export function followUpDelivery(host: { env: Env; storage: DurableObjectStorage }, admit: Admit, changed: () => void) {
  /**
   * False means try again later. A new outcome goes to the primary thread's active conversation, since only the primary
   * asks; a retry goes where its admission began, so it is never lost to a conflict or delivered twice.
   */
  const deliver = async (request: SubmitMessageRequest) => {
    const admitted = await readMessage(host.storage, request.operationId);

    const conversationId =
      admitted?.receipt.conversationId ?? primaryThread(await requireSession(host.storage)).conversationId;

    // The same path as a client message: a stopped sandbox resumes and the keep-alive starts.
    return admit(conversationId, request, { source: 'system' });
  };

  const followUps: FollowUpHost = {
    storage: host.storage,
    deliver,
    armDelivery: () => job.watch(),
    changed,
  };

  /**
   * Delivers every outcome until each is admitted. Delivery is refused while the session is settling or has no model,
   * and can fail when a sandbox will not resume.
   */
  const job: PollingJob = new PollingJob({
    capability: 'follow-up-delivery',
    job: 'follow-up-delivery',
    step: async () => {
      const owed = [await deliverAnswers(followUps), await deliverSecretAnswers(followUps)];

      return owed.some(Boolean);
    },
    everyMs: () => 15_000,
  });

  return {
    job,
    answerQuestion: (id: string, answer: AnswerQuestionRequest) => answerQuestion(followUps, id, answer),
    answerSecretRequest: (id: string, answer: AnswerSecretRequest) =>
      answerSecretRequest({ ...followUps, env: host.env }, id, answer),
  };
}
