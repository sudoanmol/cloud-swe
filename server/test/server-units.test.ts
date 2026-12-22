/**
 * Path: server/test/server-units.test.ts
 * Used by: bun run test.
 * Purpose: Fast unit tests for core server primitives: singleFlight coalescing, sameRequest equality, name-derived message IDs, and follow-up delivery (one ID across retries), cut-request handling, visibility caps and in-flight tracking.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { SubmitMessageRequest } from '@cloud-swe/protocol';
import { z } from 'zod';

import { singleFlight } from '../src/concurrency.ts';
import { sameRequest } from '../src/db/state.ts';
import { followUps, RECENT, requestsWorking, tracked } from '../src/follow-ups.ts';
import { deterministicUuid } from '../src/ids.ts';
import { storedSession } from './fakes.ts';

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

  const items = followUps({
    name: 'question',
    schema: RecordSchema,
    item: (stored) => stored.item,
    outcome: (item) =>
      item.state === 'answered' ? { key: `ans:${item.id}`, mode: 'followUp', text: item.note ?? 'ok' } : undefined,
  });

  const store = storedSession();
  const ts = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, '0')}Z`;

  // dropCut: before cut stays; pending at/after cut is deleted; decided-undelivered at/after cut stays marked delivered.
  items.write(store, {
    delivered: false,
    afterEntry: 4,
    item: { id: 'keep-open', state: 'pending', createdAt: ts(1) },
  });
  items.write(store, {
    delivered: false,
    afterEntry: 5,
    item: { id: 'cut-open', state: 'pending', createdAt: ts(2) },
  });
  items.write(store, {
    delivered: false,
    afterEntry: 6,
    item: { id: 'cut-decided', state: 'answered', createdAt: ts(3), note: 'never send' },
  });

  // Decided above the cut: what it owes the agent is still sent, below.
  items.write(store, {
    delivered: false,
    afterEntry: 4,
    item: { id: 'keep-decided', state: 'answered', createdAt: ts(3), note: 'kept' },
  });

  items.dropCut(store, 5);
  assert.ok(items.read(store, 'keep-open'));
  assert.equal(items.read(store, 'cut-open'), undefined);
  const cutDecided = items.read(store, 'cut-decided');
  assert.equal(cutDecided?.delivered, true, 'cut decided item stays visible but owes no delivery');

  const sent: string[] = [];

  const quiet = {
    store,
    armDelivery: () => {},
    changed: () => {},
    deliver: async ({ text }: SubmitMessageRequest) => sent.push(text) > 0,
  };

  assert.equal(await items.deliverAll(quiet), false);
  assert.deepEqual(sent, ['kept'], 'only the outcome decided above the cut');

  // deliverAll retries failed deliveries and does not clobber a record mutated mid-flight.
  items.write(store, {
    delivered: false,
    afterEntry: 2,
    item: { id: 'retry-me', state: 'answered', createdAt: ts(4), note: 'v1' },
  });

  let allow = false;
  let mutateMidFlight = false;
  const attempts: SubmitMessageRequest[] = [];

  const host = {
    store,
    armDelivery: () => {},
    changed: () => {},
    deliver: async (request: SubmitMessageRequest) => {
      attempts.push(request);
      assert.equal(requestsWorking(store), true, 'a delivery counts as work, which refuses a rewind');

      if (!allow) throw new Error('busy');

      if (mutateMidFlight) {
        mutateMidFlight = false;
        items.write(store, {
          delivered: false,
          afterEntry: 2,
          item: { id: 'retry-me', state: 'answered', createdAt: ts(4), note: 'v2' },
        });
      }

      return true;
    },
  };

  assert.equal(await items.deliverAll(host), true, 'failed delivery leaves work remaining');
  assert.equal(items.read(store, 'retry-me')?.delivered, false);

  allow = true;
  mutateMidFlight = true;
  assert.equal(await items.deliverAll(host), true, 'mid-flight mutation keeps delivered=false for the newer version');
  assert.equal(items.read(store, 'retry-me')?.item.note, 'v2');
  assert.equal(items.read(store, 'retry-me')?.delivered, false);

  assert.equal(await items.deliverAll(host), false, 'next pass delivers v2 cleanly');
  assert.equal(items.read(store, 'retry-me')?.delivered, true);

  // A retry names the outcome by the same operation ID, so an admission whose answer was lost is not admitted twice.
  assert.deepEqual(
    attempts.map(({ text }) => text),
    ['v1', 'v1', 'v2'],
  );
  assert.equal(attempts[1]?.operationId, attempts[0]?.operationId, 'the retry reuses its ID');
  assert.equal(attempts[0]?.operationId, await deterministicUuid('ans:retry-me'));

  items.write(store, {
    delivered: false,
    afterEntry: 2,
    item: { id: 'another', state: 'answered', createdAt: ts(5), note: 'other' },
  });
  assert.equal(await items.deliverAll(host), false);
  assert.equal(attempts.at(-1)?.text, 'other');
  assert.notEqual(attempts.at(-1)?.operationId, attempts[0]?.operationId, 'another outcome gets its own ID');

  // visible keeps all open items plus only the newest RECENT closed items.
  for (let i = 0; i < RECENT + 3; i++) {
    items.write(store, {
      delivered: true,
      afterEntry: 1,
      item: { id: `closed-${i}`, state: 'answered', createdAt: `2026-01-02T00:00:${String(i).padStart(2, '0')}Z` },
    });
  }

  const visible = items.visible(store);
  assert.equal(visible.filter((item) => item.state === 'pending').length, 1);
  assert.equal(visible.filter((item) => item.state === 'answered').length, RECENT);
  assert.equal(visible.at(-1)?.id, `closed-${RECENT + 2}`);

  // tracked always decrements on error so requestsWorking never sticks true.
  await assert.rejects(
    tracked(store, async () => {
      assert.equal(requestsWorking(store), true);
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(requestsWorking(store), false);
});

test('message IDs derive deterministically from a name', async () => {
  const first = await deterministicUuid('question:call-1');

  assert.equal(first, await deterministicUuid('question:call-1'));
  assert.notEqual(first, await deterministicUuid('question:call-2'));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
