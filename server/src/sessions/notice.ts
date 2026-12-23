import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import {
  CompactionEntry,
  type Conversation,
  type EntryDraft,
  type EntryRecord,
  ResetEntry,
} from '@earendil-works/pi-durable';

import type { LocalPiHarness } from '../core/pi-harness.ts';

// Not `pi.*`: an application kind. The entry's model message is the notice; clients never see it.
export const NOTICE_KIND = 'cloud-swe.notice';

// Records whose user-role message only the model reads: the notice, and Pi's context markers (a compaction's summary,
// a reset). Nobody wrote them, so no client sees them as a message and no list row shows them as its preview.
const MODEL_ONLY: ReadonlySet<string> = new Set([NOTICE_KIND, CompactionEntry.kind, ResetEntry.kind]);

/** Whether a Pi record's message is for the model only, not something the person or the agent said. */
export const isModelOnly = (record: Pick<EntryRecord, 'kind'>) => MODEL_ONLY.has(record.kind);

/**
 * The times of the newest messages someone wrote, for a session's last activity. A record only the model reads moves
 * nothing, and neither does a timestamp that isn't a time, such as a string Pi didn't write. A cancel can leave any
 * number of notices newest, so this reads back a page at a time until one holds a message's time or the history ends.
 */
export async function newestMessageTimes(conversation: Pick<Conversation, 'entries'>): Promise<number[]> {
  let page = await conversation.entries({ order: 'descending' }, 16, undefined, BG);

  for (;;) {
    const times = page.items
      .filter((entry) => !isModelOnly(entry))
      .flatMap((entry) => (entry.model ?? []).map(({ timestamp }) => timestamp))
      .filter((stamp) => Number.isFinite(stamp) && Number.isFinite(new Date(stamp).getTime()));

    if (times.length > 0 || page.next === undefined) return times;
    page = await conversation.entries({ order: 'descending' }, 16, page.next, BG);
  }
}

/**
 * Adds model-only context to the conversation as a passive write: it is in the model's context without being anyone's
 * message. `key` makes the write idempotent, so a retry never adds it twice.
 */
export async function writeNotice(harness: LocalPiHarness, conversationId: string, key: string, notice: string) {
  const entry: EntryDraft = {
    kind: NOTICE_KIND,
    data: {},
    model: [{ role: 'user', content: notice, timestamp: Date.now() }],
  };

  const conversation = await harness.requireConversation(conversationId);

  // Notices share Pi's request namespace with messages, whose IDs are plain UUIDs.
  await conversation.submit({ type: 'write', requestId: `notice:${key}`, entry }, BG);
}
