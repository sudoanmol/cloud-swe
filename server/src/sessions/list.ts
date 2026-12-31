import { Cursor, SessionId, SessionSummary } from '@cloud-swe/protocol';
import { repoName } from '@cloud-swe/protocol/git';
import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import { SessionStore, type StoredActivity, type StoredRepos, type StoredSession } from '../harness/session-store.ts';
import { logFault, refusal } from '../lib/errors.ts';

/** A session's row in the list. */
export function summaryView(session: StoredSession, { baseUrl }: StoredRepos, activity: StoredActivity) {
  return SessionSummary.parse({
    ...activity,
    id: session.id,
    title: session.title,
    activeConversationId: String(session.conversationId),
    baseRepo: baseUrl === null ? null : { url: baseUrl, name: repoName(baseUrl) },
    archivedAt: session.archivedAt,
    createdAt: session.createdAt,
  });
}

/** The main list, by newest activity, or the archived one, by when each was archived. Search orders as the main one. */
export type SessionList = 'activity' | 'archived';

/** A row's place in a list: newest first, then by ID. */
export type Position = { at: string; id: string };

const LISTS = {
  activity: { at: 'updated_at', where: 'archived_at IS NULL' },
  archived: { at: 'archived_at', where: 'archived_at IS NOT NULL' },
} as const satisfies Record<SessionList, { at: string; where: string }>;

export const cursorOf = (list: SessionList, position: Position | undefined): z.output<typeof Cursor> | null =>
  position ? Cursor.parse(btoa(`${list}:${position.at}:${position.id}`)) : null;

const CURSOR = /^(activity|archived):(\d{4}-\d{2}-\d{2}T[0-9:.]+Z):([0-9a-f-]{36})$/;

/** The position a client's cursor names, undefined without one. One that isn't this list's ends the request. */
export function readCursor(list: SessionList, cursor: string | undefined): Position | undefined {
  if (cursor === undefined) return undefined;
  // `Buffer` skips what isn't base64, where `atob` throws.
  const [, of, at, id] = CURSOR.exec(Buffer.from(cursor, 'base64').toString()) ?? [];

  if (of !== list || !at || !id) throw refusal('invalid_cursor');

  return { at, id };
}

/** Whether a row comes later in its list than `position`. Every row does without one. */
export const isAfter = (row: Position, position: Position | undefined): boolean =>
  !position || row.at < position.at || (row.at === position.at && row.id < position.id);

/** The first `limit` of the rows in list order, and where the page ends when there are more. */
export function pageOf<Row extends Position>(rows: readonly Row[], limit: number) {
  const page = rows.toSorted((a, b) => (isAfter(a, b) ? 1 : -1)).slice(0, limit);

  return { rows: page, next: rows.length > limit ? page.at(-1) : undefined };
}

/** What a client that holds a list is sent for the sessions that changed since. */
export function listChanges(db: StateDb, ids: Iterable<string>) {
  const changed: SessionSummary[] = [];
  const removed: string[] = [];

  for (const id of ids)
    if (db.sql.query('SELECT 1 FROM sessions WHERE id = ?').get(id)) changed.push(...summary(db, id));
    else removed.push(id);

  return { changed, removed: SessionId.array().parse(removed) };
}

/** The session's row, or none when what is stored no longer reads, which must not take the whole list with it. */
function summary(db: StateDb, id: string): SessionSummary[] {
  const store = new SessionStore(db, id);

  try {
    return [summaryView(store.requireSession(), store.repos(), store.activity())];
  } catch (error) {
    logFault('Session list row unreadable', error, { chat: id });

    return [];
  }
}

/** A page of a list, after the position the last one ended on. */
export function listSessions(db: StateDb, list: SessionList, after: Position | undefined, limit: number) {
  const { at, where } = LISTS[list];

  const found = db.sql
    .query<Position, { at: string | null; id: string | null; limit: number }>(
      `SELECT id, ${at} AS at FROM sessions
       WHERE ${where} AND ($at IS NULL OR (${at}, id) < ($at, $id))
       ORDER BY ${at} DESC, id DESC LIMIT $limit`,
    )
    .all({ at: after?.at ?? null, id: after?.id ?? null, limit: limit + 1 });

  const { rows, next } = pageOf(found, limit);

  return { sessions: rows.flatMap(({ id }) => summary(db, id)), next };
}

/** Every session's row, archived ones included, in no order. */
export const allSummaries = (db: StateDb): SessionSummary[] =>
  db.sql
    .query<{ id: string }, []>('SELECT id FROM sessions')
    .all()
    .flatMap(({ id }) => summary(db, id));
