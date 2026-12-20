/**
 * Path: server/test/deletion-teardown.test.ts
 * Used by: bun run test.
 * Purpose: A deletion's claim and teardown, without a Worker: the claim removes the session row, and the teardown still stops the claimed conversation's run and closes Pi before it empties the Thread.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { claimDeletion, teardownThread } from '../src/sessions/deletion.ts';
import { fakeSession, memoryStorage } from './fakes.ts';

/** A Thread's storage, gate and in-memory Pi, recording what the teardown does to each, in order. */
function thread(started: boolean) {
  const calls: string[] = [];
  const memory = memoryStorage();

  const storage = {
    ...memory,
    async deleteAll() {
      memory.rows.clear();
      calls.push('deleteAll');
    },
  };

  const ctx = { storage, blockConcurrencyWhile: <T>(run: () => Promise<T>) => run() };

  const harness = {
    async abort({ session }: { session: string }) {
      calls.push(`abort ${session}`);
    },
    async dispose() {
      calls.push('dispose');
    },
  };

  const lifecycle = {
    isStarted: () => started,
    async disableAlarms() {
      calls.push('disableAlarms');
    },
  };

  // SAFETY: each stand-in has every member the claim and the teardown call.
  const teardown = () => teardownThread({ storage, harness, lifecycle } as never);

  // SAFETY: as above.
  return { calls, memory, claim: (cutoff: string) => claimDeletion(ctx as never, cutoff), teardown };
}

test('a teardown after the claim stops the claimed conversation and closes Pi before emptying the Thread', async () => {
  const subject = thread(true);
  const archivedAt = new Date(Date.now() - 60_000).toISOString();
  await subject.memory.put('session', { ...fakeSession(), runtime: { conversationId: '7' }, archivedAt });

  assert.deepEqual(await subject.claim(new Date().toISOString()), { state: 'due' });
  assert.equal(await subject.memory.get('session'), undefined, 'the claim removes the session row');

  await subject.teardown();
  assert.deepEqual(subject.calls, ['abort 7', 'dispose', 'disableAlarms', 'deleteAll']);
  assert.equal(subject.memory.rows.size, 0);
});

test('a Thread that has not started this time has no Pi to stop', async () => {
  const subject = thread(false);
  await subject.memory.put('session', { ...fakeSession(), archivedAt: new Date(0).toISOString() });

  await subject.claim(new Date().toISOString());
  await subject.teardown();
  assert.deepEqual(subject.calls, ['disableAlarms', 'deleteAll']);
});

test('a session unarchived or archived after the cutoff is kept', async () => {
  const subject = thread(true);
  const session = fakeSession();
  await subject.memory.put('session', session);
  assert.deepEqual(await subject.claim(new Date().toISOString()), { state: 'kept', archivedAt: null });

  const later = new Date(Date.now() + 60_000).toISOString();
  await subject.memory.put('session', { ...session, archivedAt: later });
  assert.deepEqual(await subject.claim(new Date().toISOString()), { state: 'kept', archivedAt: later });
  assert.notEqual(await subject.memory.get('session'), undefined);
});
