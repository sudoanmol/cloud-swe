import type { StateDb } from '../../src/db/state.ts';
import { baseRepo, fakeSession, storedSession, transcriptOf } from './fakes.ts';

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
  store.saveActivity({
    ...store.activity(),
    preview: messages.at(-1) ?? null,
    updatedAt: updatedAt ?? `2026-12-0${n}T00:00:00.000Z`,
  });

  if (repo) store.saveRepos(baseRepo(`https://github.com/${repo}`, 'repo'));

  const { conversationId } = store.requireSession();

  for (const text of messages)
    transcriptOf(store).append(conversationId, { kind: 'user', user: { text, attachments: [], steered: false } });

  return store;
}
