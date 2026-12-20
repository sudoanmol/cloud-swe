/**
 * Path: server/test/server-units.test.ts
 * Used by: bun run test.
 * Purpose: Fast unit tests for core server primitives: singleFlight coalescing, sameRequest equality, name-derived message IDs, and follow-up delivery (one ID across retries), cut-request handling, visibility caps and in-flight tracking.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { SubmitMessageRequest } from '@cloud-swe/protocol';
import { z } from 'zod';

import { followUps, RECENT, requestsWorking, tracked } from '../src/follow-ups.ts';
import { readRepos, registerRepo, unregisterRepo } from '../src/git/repos.ts';
import { deterministicUuid } from '../src/ids.ts';
import { oweDeletes, owedKeys, withArmedDeletes } from '../src/sessions/file-outbox.ts';
import { sameRequest, singleFlight } from '../src/sessions/idempotency.ts';
import { memoryStorage } from './fakes.ts';

test('singleFlight coalesces concurrent calls for one key and clears on rejection so retries run', async () => {
  const flight = singleFlight<string>();
  let calls = 0;
  let rejectFirst!: (error: Error) => void;

  const first = flight.run(
    'op-1',
    () =>
      new Promise<string>((_, reject) => {
        calls++;
        rejectFirst = reject;
      }),
  );

  const joined = flight.run('op-1', async () => {
    calls++;

    return 'should-not-run';
  });

  const separate = flight.run('op-2', async () => {
    calls++;

    return 'other';
  });

  assert.equal(flight.has('op-1'), true);
  assert.equal(calls, 2, 'same key coalesced, distinct key ran concurrently');
  assert.equal(await separate, 'other');

  rejectFirst(new Error('transient'));
  await assert.rejects(first, /transient/);
  await assert.rejects(joined, /transient/);
  assert.equal(flight.has('op-1'), false, 'failed flight is removed so the key is never wedged');

  const retried = await flight.run('op-1', async () => {
    calls++;

    return 'recovered';
  });

  assert.equal(retried, 'recovered');
  assert.equal(calls, 3);
});

test('sameRequest distinguishes changed intent and matches identical payloads', () => {
  assert.equal(sameRequest({ text: 'hi', mode: 'reject' }, { text: 'hi', mode: 'reject' }), true);
  assert.equal(sameRequest({ text: 'hi', mode: 'reject' }, { text: 'hi', mode: 'followUp' }), false);
  assert.equal(sameRequest({ text: 'hi', attachments: ['a'] }, { text: 'hi', attachments: ['b'] }), false);
});

test('followUps: dropCut, delivery retry, mid-flight mutation guard, visible cap and tracked cleanup', async () => {
  const RecordSchema = z.object({
    delivered: z.boolean(),
    afterEntry: z.number(),
    item: z.object({
      id: z.string(),
      state: z.enum(['pending', 'answered']),
      createdAt: z.string(),
      note: z.string().optional(),
    }),
  });

  const store = followUps({
    prefix: 'item:',
    schema: RecordSchema,
    item: (stored) => stored.item,
    isOpen: (item) => item.state === 'pending',
    outcome: (item) =>
      item.state === 'answered'
        ? {
            key: `ans:${item.id}`,
            mode: 'followUp',
            text: item.note ?? 'ok',
            followUp: { kind: 'question_answer', questionId: crypto.randomUUID(), pairs: [] },
          }
        : undefined,
  });

  const storage = memoryStorage();
  const ts = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, '0')}Z`;

  // dropCut: before cut stays; pending at/after cut is deleted; decided-undelivered at/after cut stays marked delivered.
  await store.write(storage, {
    delivered: false,
    afterEntry: 4,
    item: { id: 'keep-open', state: 'pending', createdAt: ts(1) },
  });
  await store.write(storage, {
    delivered: false,
    afterEntry: 5,
    item: { id: 'cut-open', state: 'pending', createdAt: ts(2) },
  });
  await store.write(storage, {
    delivered: false,
    afterEntry: 6,
    item: { id: 'cut-decided', state: 'answered', createdAt: ts(3), note: 'never send' },
  });

  await store.dropCut(storage, 5);
  assert.ok(await store.read(storage, 'keep-open'));
  assert.equal(await store.read(storage, 'cut-open'), undefined);
  const cutDecided = await store.read(storage, 'cut-decided');
  assert.equal(cutDecided?.delivered, true, 'cut decided item stays visible but owes no delivery');

  // deliverAll retries failed deliveries and does not clobber a record mutated mid-flight.
  await store.write(storage, {
    delivered: false,
    afterEntry: 2,
    item: { id: 'retry-me', state: 'answered', createdAt: ts(4), note: 'v1' },
  });

  let allow = false;
  let mutateMidFlight = false;
  const attempts: SubmitMessageRequest[] = [];

  const host = {
    storage,
    armDelivery: async () => {},
    changed: () => {},
    deliver: async (request: SubmitMessageRequest) => {
      attempts.push(request);

      if (!allow) throw new Error('busy');

      if (mutateMidFlight) {
        mutateMidFlight = false;
        await store.write(storage, {
          delivered: false,
          afterEntry: 2,
          item: { id: 'retry-me', state: 'answered', createdAt: ts(4), note: 'v2' },
        });
      }

      return true;
    },
  };

  assert.equal(await store.deliverAll(host), true, 'failed delivery leaves work remaining');
  assert.equal((await store.read(storage, 'retry-me'))?.delivered, false);

  allow = true;
  mutateMidFlight = true;
  assert.equal(await store.deliverAll(host), true, 'mid-flight mutation keeps delivered=false for the newer version');
  assert.equal((await store.read(storage, 'retry-me'))?.item.note, 'v2');
  assert.equal((await store.read(storage, 'retry-me'))?.delivered, false);

  assert.equal(await store.deliverAll(host), false, 'next pass delivers v2 cleanly');
  assert.equal((await store.read(storage, 'retry-me'))?.delivered, true);

  // A retry names the outcome by the same operation ID, so an admission whose answer was lost is not admitted twice.
  assert.deepEqual(
    attempts.map(({ text }) => text),
    ['v1', 'v1', 'v2'],
  );
  assert.equal(attempts[1]?.operationId, attempts[0]?.operationId, 'the retry reuses its ID');
  assert.equal(attempts[0]?.operationId, await deterministicUuid('ans:retry-me'));

  await store.write(storage, {
    delivered: false,
    afterEntry: 2,
    item: { id: 'another', state: 'answered', createdAt: ts(5), note: 'other' },
  });
  assert.equal(await store.deliverAll(host), false);
  assert.equal(attempts.at(-1)?.text, 'other');
  assert.notEqual(attempts.at(-1)?.operationId, attempts[0]?.operationId, 'another outcome gets its own ID');

  // visible keeps all open items plus only the newest RECENT closed items.
  for (let i = 0; i < RECENT + 3; i++) {
    await store.write(storage, {
      delivered: true,
      afterEntry: 1,
      item: { id: `closed-${i}`, state: 'answered', createdAt: `2026-01-02T00:00:${String(i).padStart(2, '0')}Z` },
    });
  }

  const visible = await store.visible(storage);
  assert.equal(visible.filter((item) => item.state === 'pending').length, 1);
  assert.equal(visible.filter((item) => item.state === 'answered').length, RECENT);
  assert.equal(visible.at(-1)?.id, `closed-${RECENT + 2}`);

  // tracked always decrements on error so requestsWorking never sticks true.
  await assert.rejects(
    tracked(storage, async () => {
      assert.equal(requestsWorking(storage), true);
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(requestsWorking(storage), false);
});

test('message IDs derive deterministically from a name', async () => {
  const first = await deterministicUuid('question:call-1');

  assert.equal(first, await deterministicUuid('question:call-1'));
  assert.notEqual(first, await deterministicUuid('question:call-2'));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('unregisterRepo promotes the first remaining repo to base when the base repo is removed', async () => {
  const storage = memoryStorage();
  await registerRepo(storage, 'https://github.com/octo/first', 'first');
  await registerRepo(storage, 'https://github.com/octo/second', 'second');

  assert.deepEqual(
    (await readRepos(storage)).map(({ path, base }) => ({ path, base })),
    [
      { path: 'first', base: true },
      { path: 'second', base: false },
    ],
  );

  await unregisterRepo(storage, 'https://github.com/octo/first');
  assert.deepEqual(
    (await readRepos(storage)).map(({ path, base }) => ({ path, base })),
    [{ path: 'second', base: true }],
  );

  await unregisterRepo(storage, 'https://github.com/octo/second');
  assert.deepEqual(await readRepos(storage), []);
});

test('withArmedDeletes arms the retry job before any outbox write commits', async () => {
  const storage = memoryStorage();
  const events: string[] = [];

  await withArmedDeletes(
    storage,
    async () => {
      assert.deepEqual(await owedKeys(storage), [], 'outbox is empty when arming runs');
      events.push('armed');
    },
    async (tx, armed) => {
      if (!armed) return undefined;
      await oweDeletes(tx, ['session/evicted.png']);
      events.push('committed');

      return true;
    },
  );

  assert.deepEqual(events, ['armed', 'committed']);
  assert.deepEqual(await owedKeys(storage), ['session/evicted.png']);
});
