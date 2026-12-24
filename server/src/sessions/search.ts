import { SEARCH_LIMITS, type SearchSessionsResponse } from '@cloud-swe/protocol/search';

import type { StateDb } from '../db/state.ts';
import { SessionStore } from '../harness/session-store.ts';
import { redactSecrets } from '../lib/redact.ts';
import { cutText } from '../lib/text.ts';
import { allSummaries, isAfter, pageOf, type Position } from './list.ts';
import { knownSecrets, type SecretsHost } from './session-host.ts';

type Result = SearchSessionsResponse['results'][number];

// How much of the message a snippet keeps before the word it found.
const LEAD = 30;

/** The query's distinct words, lowercased. */
const words = (query: string) => [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];

/** The condition for a message to hold `word`, and its parameter. The index finds words of three characters or more. */
const holds = (word: string) =>
  /.{3}/su.test(word)
    ? {
        sql: 'id IN (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?)',
        value: `"${word.replaceAll('"', '""')}"`,
      }
    : { sql: String.raw`search_text LIKE ? ESCAPE '\'`, value: `%${word.replace(/[\\%_]/g, String.raw`\$&`)}%` };

/** The sessions with a message that holds `word`. */
function sessionsHolding(db: StateDb, word: string): Set<string> {
  const { sql, value } = holds(word);

  const rows = db.sql
    .query<{ id: string }, [string]>(
      `SELECT DISTINCT session_id AS id FROM entries WHERE search_text IS NOT NULL AND ${sql}`,
    )
    .all(value);

  return new Set(rows.map(({ id }) => id));
}

/** The session's newest message among those that hold the most of the words. */
function bestMessage(db: StateDb, sessionId: string, terms: readonly string[]): string {
  const conditions = terms.map(holds);

  const row = db.sql
    .query<{ text: string }, string[]>(
      `SELECT search_text AS text FROM entries WHERE session_id = ? AND search_text IS NOT NULL
       ORDER BY ${conditions.map(({ sql }) => `(${sql})`).join(' + ')} DESC, id DESC LIMIT 1`,
    )
    .get(sessionId, ...conditions.map(({ value }) => value));

  return row?.text ?? '';
}

const environmentOf = (db: StateDb, id: string) => new SessionStore(db, id).session()?.environment;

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

  return `${start > 0 ? '…' : ''}${cutText(text, room, start)}${start + room < text.length ? '…' : ''}`;
}

/**
 * One page of the sessions whose title, repository name or messages hold every word, archived ones included. `after` is
 * the last page's end. The field that holds the most words is the one shown, title first on a tie.
 */
export function searchSessions(
  { db, credentials }: SecretsHost,
  query: string,
  after: Position | undefined,
  limit: number,
) {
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

  const results = rows.map(({ session: found, field }): Result => {
    // Messages are stored without the secrets known then. One saved since is taken out here.
    const redacted = (text: string) =>
      redactSecrets(text, knownSecrets({ db, credentials }, environmentOf(db, found.id)));

    const session = {
      ...found,
      title: found.title && redacted(found.title),
      preview: found.preview && redacted(found.preview),
    };

    if (field !== 'preview') return { session, match: { field } };

    return { session, match: { field, snippet: snippet(redacted(bestMessage(db, found.id, terms)), terms) } };
  });

  return { results, next };
}
