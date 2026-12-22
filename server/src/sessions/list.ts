/**
 * Path: server/src/sessions/list.ts
 * Used by: server/src/sessions/{routes,search}.ts.
 * Purpose: The chat lists, read from the main database alone: each session's row, the main and archived lists a page at a time, and the cursors between pages.
 */

import type { SessionSummary } from '@cloud-swe/protocol';
import { ArchivedListPosition, summaryView, SummaryListPosition } from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import { logFault } from '../errors.ts';
import { SessionStore } from '../session-store.ts';

/** The main list, by newest activity, or the archived one, by when each was archived. Search orders as the main one. */
export type SessionList = 'activity' | 'archived';

/** A row's place in a list: newest first, then by ID. */
export type Position = { at: string; id: string };

const LISTS = {
  activity: { schema: SummaryListPosition, at: 'updated_at', where: 'archived_at IS NULL' },
  archived: { schema: ArchivedListPosition, at: 'archived_at', where: 'archived_at IS NOT NULL' },
} as const satisfies Record<SessionList, { schema: z.ZodString; at: string; where: string }>;

export const cursorOf = (list: SessionList, position: Position | undefined): string | null =>
  position ? btoa(`${list}:${position.at}:${position.id}`) : null;

/** The position a client's cursor names, or undefined when it isn't one of this list's. */
export function readCursor(list: SessionList, cursor: string): Position | undefined {
  try {
    const text = LISTS[list].schema.parse(atob(cursor)).slice(list.length + 1);
    const colon = text.lastIndexOf(':');

    return { at: text.slice(0, colon), id: text.slice(colon + 1) };
  } catch {
    return undefined;
  }
}

/** Whether a row comes later in its list than `position`. Every row does without one. */
export const isAfter = (row: Position, position: Position | undefined): boolean =>
  !position || row.at < position.at || (row.at === position.at && row.id < position.id);

/** The first `limit` of the rows in list order, and where the page ends when there are more. */
export function pageOf<Row extends Position>(rows: readonly Row[], limit: number) {
  const page = rows.toSorted((a, b) => (isAfter(a, b) ? 1 : -1)).slice(0, limit);

  return { rows: page, next: rows.length > limit ? page.at(-1) : undefined };
}

/** The session's row, or none when what is stored no longer reads, which must not take the whole list with it. */
function summary(db: StateDb, id: string): SessionSummary[] {
  const store = new SessionStore(db, id);

  try {
    return [summaryView(store.requireSession(), store.repos(), store.activity())];
  } catch (error) {
    if (error instanceof Error) logFault('Session list row unreadable', error, id);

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
