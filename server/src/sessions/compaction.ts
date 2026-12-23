import type { Session } from '@cloud-swe/protocol';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { type ContextView, type Conversation, DEFAULT_COMPACTION_POLICY, LiveDoc } from '@earendil-works/pi-durable';

import { failure, type Result, success } from '../lib/errors.ts';
import { failureFromDetail } from './failures.ts';

/** The conversation's running compaction and its newest compaction failure. */
export const compactionState = (
  conversation: Conversation,
): Promise<Pick<Session, 'compaction' | 'compactionFailure'>> =>
  // A document draft does not outlive its transaction, so only plain values leave it.
  conversation.commit(async (tx) => {
    const { compactions, compactionFailure: failed } = await tx.doc(LiveDoc, conversation.id);
    const running = compactions?.[0];

    return {
      compaction: running
        ? {
            reason: running.trigger,
            blocking: running.blocking,
            attempt: running.attempt,
            ...(running.retry && { nextAttemptAt: new Date(running.retry.at).toISOString() }),
          }
        : null,
      compactionFailure: failed ? { reason: failed.trigger, ...failureFromDetail(failed.error) } : null,
    };
  }, BG);

/**
 * The smallest conversation a manual compaction accepts. A summary keeps the newest `keepRecentTokens` of the
 * messages as they are, so below twice that it would replace less than it keeps (and below once, nothing at all).
 */
const MIN_COMPACT_TOKENS = 2 * DEFAULT_COMPACTION_POLICY.keepRecentTokens;

/** The model messages' size as Pi's cut counts it: an estimate per message, the head marker's summary included. */
function messageTokens(view: ContextView): number {
  return view.messages.reduce((tokens, message) => tokens + estimateMessageTokens(message), 0);
}

/** Starts compacting the conversation. Pi summarizes while it keeps working. */
export async function startCompaction(
  conversation: Conversation,
  instructions: string | undefined,
): Promise<Result<null>> {
  if ((await compactionState(conversation)).compaction) return failure('compaction_running');

  if (messageTokens(await conversation.context(BG)) < MIN_COMPACT_TOKENS) return failure('nothing_to_compact');
  await conversation.compact(instructions, BG);

  return success(null);
}
