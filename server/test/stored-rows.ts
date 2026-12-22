/**
 * Path: server/test/stored-rows.ts
 * Used by: server/test/{session-list.test,session-search.test}.ts.
 * Purpose: Sessions written straight into the main database, with the list row and messages a test names.
 */

import type { StateDb } from '../src/db/state.ts';
import { fakeSession, storedSession } from './fakes.ts';

type Row = {
  title?: string;
  /** The base repository's GitHub name, such as `octo/hello`. */
  repo?: string;
  /** What the active conversation holds, oldest first. */
  messages?: string[];
  updatedAt?: string;
  archivedAt?: string;
};

export const rowId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function writeRow(db: StateDb, n: number, { title, repo, messages = [], updatedAt, archivedAt }: Row = {}) {
  const session = fakeSession({ id: rowId(n), title: title ?? null, archivedAt: archivedAt ?? null });
  const store = storedSession(session, db);
  store.saveActivity({ ...store.activity(), updatedAt: updatedAt ?? `2026-12-0${n}T00:00:00.000Z` });

  if (repo) store.saveRepos([{ url: `https://github.com/${repo}`, path: 'repo', base: true }]);

  for (const [index, text] of messages.entries())
    db.sql.query('INSERT INTO messages (session_id, entry, text) VALUES (?, ?, ?)').run(store.id, index + 1, text);

  return store;
}
