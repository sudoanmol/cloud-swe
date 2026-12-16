/**
 * Path: server/src/sessions/notice.ts
 * Used by: server/src/sessions/{cancellation,conversations,messages,projection,summary,transcript,workspace-ready}.ts.
 * Purpose: Server-written notices for the model (a replaced sandbox, or a follow-up a cancellation withdrew) and the native Pi entry that carries them.
 */

import { NOTICE_LIMIT } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import {
  CompactionEntry,
  type Conversation,
  type EntryDraft,
  type EntryRecord,
  ResetEntry,
} from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { requireConversation } from './pi.ts';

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

// Request IDs of notice writes. They share Pi's request namespace with message operations.
const NOTICE_PREFIX = 'notice:';

/** Whether a Pi request ID is a notice write rather than a message. */
export const isNotice = (requestId: string) => requestId.startsWith(NOTICE_PREFIX);

/**
 * The text the model sees once after its sandbox was deleted and replaced.
 * `repos` describes the repositories and session branches known before the deletion, one per line, and `background`
 * the background commands that were running in it, which ended with it.
 */
export function sandboxReplacedNotice(repos: readonly string[], background: readonly string[] = []): string {
  const ended =
    background.length === 0
      ? ''
      : `\n\nThese background commands were running and ended with the old sandbox; they were not restarted:\n${background
          .slice(0, 8)
          .map((command) => `- ${command.slice(0, 200)}`)
          .join('\n')}`;

  // An oversized notice would block every later message, so the list gets what the fixed text leaves, with a margin.
  let room = NOTICE_LIMIT - 1500 - ended.length;

  const listed = repos
    .values()
    .filter((repo) => (room -= repo.length + 3) >= 0)
    .map((repo) => `- ${repo}`)
    .toArray();

  const omitted = repos.length - listed.length;

  const known =
    repos.length === 0
      ? ''
      : `\n\nRepositories and session branches known before the deletion:\n${listed.join('\n')}${omitted > 0 ? `\n- and ${omitted} more` : ''}`;

  return (
    'Your previous sandbox was deleted after a long period of inactivity and this is a new, empty one. ' +
    'Earlier file edits in this conversation no longer exist here. ' +
    'Check for pushed work and re-clone it before continuing. ' +
    "If you can't find the work, tell the user what's gone and ask where to go next instead of guessing." +
    known +
    ended
  );
}

/**
 * Adds model-only context to the conversation as a passive write: it is in the model's context without being anyone's
 * message. `key` makes the write idempotent, so a retry never adds it twice.
 */
export async function writeNotice(harness: PiHarness, conversationId: string, key: string, notice: string) {
  const entry: EntryDraft = {
    kind: NOTICE_KIND,
    data: {},
    model: [{ role: 'user', content: notice, timestamp: Date.now() }],
  };

  const conversation = await requireConversation(harness, conversationId);

  await conversation.submit({ type: 'write', requestId: NOTICE_PREFIX + key, entry }, BG);
}
