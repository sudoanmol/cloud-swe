import { Cursor, SessionId, SessionSummary } from '@cloud-swe/protocol';
import { repoName } from '@cloud-swe/protocol/git';
import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import {
  SessionStore,
  SUBAGENT,
  type StoredActivity,
  type StoredRepos,
  type StoredSession,
} from '../harness/session-store.ts';
import { thread } from '../harness/threads.ts';
import { logFault, refusal } from '../lib/errors.ts';

/** A session's row in the list. */
export function summaryView(
  session: StoredSession,
  parentId: string | null,
  { baseUrl }: StoredRepos,
  activity: StoredActivity,
) {
  return SessionSummary.parse({
    ...activity,
    id: session.id,
    parentId,
    title: session.title,
    activeConversationId: String(session.conversationId),
    baseRepo: baseUrl === null ? null : { url: baseUrl, name: repoName(baseUrl) },
    settledAt: session.settledAt,
    createdAt: session.createdAt,
  });
}

/** The main list, by newest activity, or the settled one, by when each was settled. Search orders as the main one. */
export type SessionList = 'activity' | 'settled';

/** A row's place in a list: newest first, then by ID. */
export type Position = { at: string; id: string };

const LISTS = {
  activity: { at: 'updated_at', where: 'settled_at IS NULL' },
  settled: { at: 'settled_at', where: 'settled_at IS NOT NULL' },
} as const satisfies Record<SessionList, { at: string; where: string }>;

// A subagent in its parent's sandbox has none stored: its repositories are its parent's.
const BASE_REPO = `CASE role WHEN '${SUBAGENT}'
  THEN (SELECT repos ->> 'baseUrl' FROM sessions AS parent WHERE parent.id = sessions.parent_session_id)
  ELSE repos ->> 'baseUrl' END`;

export const cursorOf = (list: SessionList, position: Position | undefined): z.output<typeof Cursor> | null =>
  position ? Cursor.parse(btoa(`${list}:${position.at}:${position.id}`)) : null;

const CURSOR = /^(activity|settled):(\d{4}-\d{2}-\d{2}T[0-9:.]+Z):([0-9a-f-]{36})$/;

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
    return [summaryView(store.requireSession(), thread(db, id)?.parent ?? null, store.repos(), store.activity())];
  } catch (error) {
    logFault('Session list row unreadable', error, { chat: id });

    return [];
  }
}

type Page = {
  /** The position the page before ended on. */
  after?: Position;
  limit: number;
  /** Only the chats with this base repository; null for those with none. */
  repo?: string | null;
};

/** A page of a list. */
export function listSessions(db: StateDb, list: SessionList, { after, limit, repo }: Page) {
  const { at, where } = LISTS[list];

  const found = db.sql
    .query<Position, Record<string, string | number | null>>(
      `SELECT id, ${at} AS at FROM sessions
       WHERE ${where} AND ($at IS NULL OR (${at}, id) < ($at, $id))
         AND ($isAnyRepo OR ${BASE_REPO} IS $repo)
       ORDER BY ${at} DESC, id DESC LIMIT $limit`,
    )
    .all({
      at: after?.at ?? null,
      id: after?.id ?? null,
      limit: limit + 1,
      isAnyRepo: repo === undefined ? 1 : 0,
      repo: repo ?? null,
    });

  const { rows, next } = pageOf(found, limit);

  return { sessions: rows.flatMap(({ id }) => summary(db, id)), next };
}

/** Every session's row, settled ones included, in no order. */
export const allSummaries = (db: StateDb): SessionSummary[] =>
  db.sql
    .query<{ id: string }, []>('SELECT id FROM sessions')
    .all()
    .flatMap(({ id }) => summary(db, id));
