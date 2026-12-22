/**
 * Path: server/src/sessions/search.ts
 * Used by: server/src/sessions/{activity,conversations,routes}.ts.
 * Purpose: Searching every session by its title, base repository name and messages: the copy of each active conversation's messages in the main database, which rows match and where, and one page of them in list order.
 */

import { NativeContent } from '@cloud-swe/protocol/native';
import { SEARCH_LIMITS, type SearchSessionsResponse, type SessionMatch } from '@cloud-swe/protocol/search';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type { EntryId, EntryRecord } from '@earendil-works/pi-durable';

import type { StateDb } from '../db/state.ts';
import type { LocalPiHarness } from '../pi-harness.ts';
import type { SessionStore } from '../session-store.ts';
import { allSummaries, isAfter, pageOf, type Position } from './list.ts';
import { isModelOnly } from './notice.ts';

type Result = SearchSessionsResponse['results'][number];

// Entries read from Pi at a time while copying.
const COPY_PAGE = 100;

// How much of the message a snippet keeps before the word it found.
const LEAD = 30;

/** An entry's text if it is a user or assistant message with any, its spaces collapsed; never a model-only record. */
function messageText(record: EntryRecord): string | undefined {
  const message = record.model?.length === 1 ? record.model[0] : undefined;

  if (isModelOnly(record) || (message?.role !== 'user' && message?.role !== 'assistant')) return undefined;

  return (
    NativeContent.parse(message.content)
      .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim() || undefined
  );
}

const copiedTo = ({ db, id }: SessionStore) =>
  db.sql.query<{ entry: number }, [string]>('SELECT mirrored_entry AS entry FROM sessions WHERE id = ?').get(id)
    ?.entry ?? 0;

const setCopiedTo = ({ db, id }: SessionStore, entry: number) =>
  db.sql.query('UPDATE sessions SET mirrored_entry = ? WHERE id = ?').run(entry, id);

/** Copies what the active conversation gained since the last copy. */
export async function copyMessages(store: SessionStore, harness: LocalPiHarness): Promise<void> {
  const { conversationId } = store.requireSession().runtime;
  const conversation = await harness.requireConversation(conversationId);
  let more = true;

  while (more) {
    // SAFETY: only a lower bound for the scan; it need not name an entry.
    const minEntryId = (copiedTo(store) + 1) as EntryId;
    const { items, next } = await conversation.entries({ minEntryId, order: 'ascending' }, COPY_PAGE, undefined, BG);

    more = store.transaction(() => {
      const last = items.at(-1);

      // A rewind during the read moved the session to another conversation, whose own messages the next copy takes.
      if (!last || store.requireSession().runtime.conversationId !== conversationId) return false;

      for (const item of items) {
        const text = messageText(item);

        if (text !== undefined)
          store.db.sql
            .query('INSERT INTO messages (session_id, entry, text) VALUES (?, ?, ?)')
            .run(store.id, Number(item.id), text);
      }

      setCopiedTo(store, Number(last.id));

      return next !== undefined;
    });
  }
}

/** Drops the messages from entry `before` on, which a rewind cut off. Called inside the rewind's transaction. */
export function forgetMessages(store: SessionStore, before: number) {
  store.db.sql.query('DELETE FROM messages WHERE session_id = ? AND entry >= ?').run(store.id, before);
  setCopiedTo(store, Math.min(copiedTo(store), before - 1));
}

export const newestMessage = ({ db, id }: SessionStore): string | undefined =>
  db.sql
    .query<{ text: string }, [string]>('SELECT text FROM messages WHERE session_id = ? ORDER BY entry DESC LIMIT 1')
    .get(id)?.text;

/** The query's distinct words, lowercased. */
const words = (query: string) => [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];

/** The condition for a message to hold `word`, and its parameter. The index finds words of three characters or more. */
const holds = (word: string) =>
  /.{3}/su.test(word)
    ? {
        sql: 'id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)',
        value: `"${word.replaceAll('"', '""')}"`,
      }
    : { sql: String.raw`text LIKE ? ESCAPE '\'`, value: `%${word.replace(/[\\%_]/g, String.raw`\$&`)}%` };

/** The sessions with a message that holds `word`. */
function sessionsHolding(db: StateDb, word: string): Set<string> {
  const { sql, value } = holds(word);

  const rows = db.sql
    .query<{ id: string }, [string]>(`SELECT DISTINCT session_id AS id FROM messages WHERE ${sql}`)
    .all(value);

  return new Set(rows.map(({ id }) => id));
}

/** The session's newest message among those that hold the most of the words. */
function bestMessage(db: StateDb, sessionId: string, terms: readonly string[]): string {
  const conditions = terms.map(holds);

  const row = db.sql
    .query<{ text: string }, string[]>(
      `SELECT text FROM messages WHERE session_id = ?
       ORDER BY ${conditions.map(({ sql }) => `(${sql})`).join(' + ')} DESC, entry DESC LIMIT 1`,
    )
    .get(sessionId, ...conditions.map(({ value }) => value));

  return row?.text ?? '';
}

/**
 * The stretch of `text` around the first of the words in it, cut to the snippet limit with `…` at each cut, never
 * through a surrogate pair. When lowercasing changes the text's length the offsets no longer line up, so it starts at
 * the beginning.
 */
function snippet(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  const term = terms.find((each) => lower.includes(each)) ?? '';
  const start = lower.length === text.length ? Math.max(0, lower.indexOf(term) - LEAD) : 0;
  const room = SEARCH_LIMITS.snippet - 2;

  const body = text
    .slice(start, start + room)
    .replace(/^[\uDC00-\uDFFF]/, '')
    .replace(/[\uD800-\uDBFF]$/, '');

  return `${start > 0 ? '…' : ''}${body}${start + room < text.length ? '…' : ''}`;
}

/**
 * One page of the sessions whose title, repository name or messages hold every word, archived ones included. `after` is
 * the last page's end. The field that holds the most words is the one shown, title first on a tie.
 */
export function searchSessions(db: StateDb, query: string, after: Position | undefined, limit: number) {
  const terms = words(query);
  const inMessages = terms.map((term) => sessionsHolding(db, term));

  const hits = allSummaries(db).flatMap((session) => {
    if (!isAfter({ at: session.updatedAt, id: session.id }, after)) return [];
    const title = session.title?.toLowerCase() ?? '';
    const repo = session.baseRepo?.name.toLowerCase() ?? '';

    const fields = [
      { field: 'title', held: terms.map((term) => title.includes(term)) },
      { field: 'repo', held: terms.map((term) => repo.includes(term)) },
      { field: 'preview', held: inMessages.map((sessions) => sessions.has(session.id)) },
    ] as const;

    if (!terms.every((_, index) => fields.some(({ held }) => held[index]))) return [];
    const count = ({ held }: (typeof fields)[number]) => held.filter(Boolean).length;
    const { field } = fields.reduce((best, next) => (count(next) > count(best) ? next : best));

    return [{ session, field, at: session.updatedAt, id: session.id }];
  });

  const { rows, next } = pageOf(hits, limit);

  const results = rows.map(({ session, field }): Result => {
    const match: SessionMatch =
      field === 'preview' ? { field, snippet: snippet(bestMessage(db, session.id, terms), terms) } : { field };

    return { session, match };
  });

  return { results, next };
}
