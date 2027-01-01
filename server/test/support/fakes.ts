import { randomBytes } from 'node:crypto';

import { OperationId } from '@cloud-swe/protocol';
import type { z } from 'zod';

import type { Images } from '../../src/attachments/image-refs.ts';
import { StateDb } from '../../src/db/state.ts';
import { PERSON } from '../../src/harness/said.ts';
import { SessionStore, StoredSession } from '../../src/harness/session-store.ts';
import { Transcript } from '../../src/harness/store.ts';
import type { Threads } from '../../src/harness/threads.ts';

export const memoryDb = () => new StateDb(':memory:', randomBytes(32).toString('hex'));
export const MODEL = { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'medium' } as const;

/** The session's transcript. `secrets` are the values the server knows that search must never show. */
export const transcriptOf = ({ db, id }: SessionStore, secrets: string[] = []) => new Transcript(db, id, () => secrets);

/** What the transcript holds of a message of the person's. */
export const userSaid = (text: string) => ({
  ...PERSON,
  text,
  attachments: [],
  operationId: OperationId.parse(crypto.randomUUID()),
  steered: false,
});

/** The pictures of a chat that has none. */
export const noImages: Images = {
  modelImage: () => Promise.reject(new Error('This chat has no pictures')),
  modelLength: () => 0,
};

/** The server around one chat that works with no other. */
export const noThreads: Threads = {
  delegate: () => Promise.reject(new Error('No other chats')),
  arrived: () => {},
  changed: () => {},
  stop: () => {},
  secrets: () => [],
};

/** One registered repository, the base. */
export const baseRepo = (url: string, path: string) => ({ baseUrl: url, repos: [{ url, path }] });

/** A stored session in the environment `dev`. */
export function fakeSession(overrides: Partial<z.input<typeof StoredSession>> = {}) {
  return StoredSession.parse({
    id: crypto.randomUUID(),
    conversationId: 1,
    workspace: { id: crypto.randomUUID() },
    worktree: null,
    environment: 'dev',
    title: null,
    titleFrom: null,
    settledAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  });
}

/** A session's rows with an empty conversation, in a database of their own unless one is given. */
export function storedSession(session = fakeSession(), db = memoryDb()) {
  const store = new SessionStore(db, session.id);
  store.createSession(session, { baseUrl: null, repos: [] });
  const conversationId = transcriptOf(store).createConversation(MODEL);
  store.saveSession({ ...session, conversationId });

  return store;
}
