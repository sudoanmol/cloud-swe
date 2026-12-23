import { randomBytes } from 'node:crypto';

import type { z } from 'zod';

import { SessionStore, StoredSession } from '../../src/core/session-store.ts';
import { StateDb } from '../../src/db/state.ts';

export const memoryDb = () => new StateDb(':memory:', randomBytes(32).toString('hex'));

/** A stored session in the environment `dev`. */
export function fakeSession(overrides: Partial<z.input<typeof StoredSession>> = {}) {
  return StoredSession.parse({
    id: crypto.randomUUID(),
    runtime: { conversationId: '1' },
    workspace: { id: crypto.randomUUID() },
    environment: 'dev',
    title: null,
    titleFrom: null,
    archivedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  });
}

/** A session's rows, in a database of their own unless one is given. */
export function storedSession(session = fakeSession(), db = memoryDb()) {
  const store = new SessionStore(db, session.id);
  store.createSession(session, []);

  return store;
}
