/**
 * Path: server/test/fakes.ts
 * Used by: server/test/{attachment-files.test,database.test,environment-delivery.test,git-repos.test,message-records.test,provider-live.test,sandbox-sync.test,secret-answer-race.test,server-units.test,session-list.test,session-search.test,stored-rows,supervisor.test,tool-images.test,workspace-store.test}.ts.
 * Purpose: Stored sessions, and a main database in memory, for tests that write rows directly.
 */

import { randomBytes } from 'node:crypto';

import { StoredSession } from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { StateDb } from '../src/db/state.ts';
import { SessionStore } from '../src/session-store.ts';

export const memoryDb = () => new StateDb(':memory:', randomBytes(32).toString('hex'));

/** A stored session in the environment `dev`. */
export function fakeSession(overrides: Partial<z.input<typeof StoredSession>> = {}) {
  return StoredSession.parse({
    id: crypto.randomUUID(),
    runtime: { conversationId: '1' },
    model: { provider: 'anthropic', id: 'm' },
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
