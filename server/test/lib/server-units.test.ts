import assert from 'node:assert/strict';
import test from 'node:test';

import type { SubmitMessageRequest } from '@cloud-swe/protocol';
import { z } from 'zod';

import { sameRequest } from '../../src/db/state.ts';
import { followUps, RECENT, requestsWorking } from '../../src/harness/follow-ups.ts';
import { singleFlight } from '../../src/lib/concurrency.ts';
import { failure, success } from '../../src/lib/errors.ts';
import { deterministicUuid } from '../../src/lib/ids.ts';
import { storedSession } from '../support/fakes.ts';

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

test('followUps: dropCut, delivery retry, the first decision, and the visible cap', async () => {
  const Item = z.object({ id: z.string(), state: z.enum(['pending', 'answered']), note: z.string().optional() });

  const items = followUps({
    name: 'question',
    field: 'item',
    schema: Item,
    outcome: 'ans',
    message: ({ note }) => note ?? 'ok',
    from: () => ({ kind: 'person' }),
    notFound: 'question_not_found',
  });

  const store = storedSession();
  const owed = (id: string) =>
    store.db.sql.query<{ owed: number }, [string]>('SELECT owed FROM follow_ups WHERE id = ?').get(id)?.owed;

  // dropCut: before the cut stays; pending after it is deleted; decided after it stays, but is never sent.
  items.file(store, { id: 'keep-open', state: 'pending' }, 4);
  items.file(store, { id: 'cut-open', state: 'pending' }, 5);
  items.file(store, { id: 'cut-decided', state: 'answered', note: 'never send' }, 6);
  items.file(store, { id: 'keep-decided', state: 'answered', note: 'kept' }, 4);
  assert.deepEqual([owed('cut-open'), owed('cut-decided')], [0, 1]);

  items.dropCut(store, 5);
  assert.ok(items.has(store, 'keep-open'));
  assert.equal(items.has(store, 'cut-open'), false);
  assert.ok(items.has(store, 'cut-decided'), 'a decided one stays visible');
  assert.equal(owed('cut-decided'), 0);

  let answer = async () => true;
  const attempts: SubmitMessageRequest[] = [];

  const host = {
    store,
    armDelivery: () => {},
    changed: () => {},
    deliver: async (request: SubmitMessageRequest) => {
      attempts.push(request);
      assert.equal(requestsWorking(store), true, 'a delivery counts as work, which refuses a rewind');

      return answer();
    },
  };

  const texts = () => attempts.splice(0).map(({ text }) => text);

  assert.equal(await items.deliverAll(host), false);
  assert.deepEqual(texts(), ['kept'], 'only the outcome decided above the cut');

  // The first decision is saved before it is sent, and one that is refused or fails is sent again by the same ID, so an
  // admission whose answer was lost is not admitted twice.
  answer = async () => false;
  const decide = (note: string) =>
    items.decide(host, 'keep-open', (item) => success({ ...item, state: 'answered', note }));

  assert.deepEqual(await decide('first'), success({ id: 'keep-open', state: 'answered', note: 'first' }));
  answer = async () => {
    throw new Error('busy');
  };
  assert.deepEqual(await decide('second'), success({ id: 'keep-open', state: 'answered', note: 'first' }));
  assert.equal(await items.deliverAll(host), true, 'a failed delivery leaves work remaining');
  assert.equal(requestsWorking(store), false, 'a failed delivery is no longer work');

  answer = async () => true;
  assert.equal(await items.deliverAll(host), false);
  assert.equal(owed('keep-open'), 0);
  assert.equal(new Set(attempts.map(({ operationId }) => operationId)).size, 1);
  assert.equal(attempts[0]?.operationId, deterministicUuid('ans:keep-open'));
  assert.deepEqual(texts(), ['first', 'first', 'first', 'first']);
  assert.deepEqual(await items.decide(host, 'missing', success), failure('question_not_found'));

  // visible keeps every open item, and only the newest RECENT decided ones.
  items.file(store, { id: 'open', state: 'pending' }, 1);

  for (let i = 0; i < RECENT + 3; i++) items.file(store, { id: `closed-${i}`, state: 'answered' }, 1);

  const visible = items.visible(store);
  assert.equal(visible.filter((item) => item.state === 'pending').length, 1);
  assert.equal(visible.filter((item) => item.state === 'answered').length, RECENT);
  assert.equal(visible.at(-1)?.id, `closed-${RECENT + 2}`);
});

test('message IDs derive deterministically from a name', async () => {
  const first = deterministicUuid('question:call-1');

  assert.equal(first, deterministicUuid('question:call-1'));
  assert.notEqual(first, deterministicUuid('question:call-2'));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
