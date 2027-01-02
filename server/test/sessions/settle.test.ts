import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import type { Credentials } from '../../src/account/credentials.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { call, model, option, refusal, waitFor } from '../support/rig.ts';

const ids = async (rig: Rig, query = '') => (await rig.list(query)).sessions.map(({ id }) => id);

test('settling moves a session to the settled list, newest settled first, and unsettling moves it back', async () => {
  await using rig = await lifecycleRig();

  const a = await rig.create();
  const b = await rig.create();
  const c = await rig.create();
  const events = await rig.events(a.id);
  await events.next();

  const settled = await rig.putAway(a.id);
  assert.ok(settled.settledAt);
  assert.equal((await events.until((state) => state.session.settledAt !== null)).session.settledAt, settled.settledAt);
  assert.equal((await rig.putAway(a.id)).settledAt, settled.settledAt, 'settling again keeps the first time');
  assert.equal((await rig.session(a.id)).settledAt, settled.settledAt);
  events.close();

  await rig.putAway(c.id);
  await waitFor(
    () => ids(rig),
    (main) => main.length === 1,
  );
  assert.deepEqual(await ids(rig), [b.id], 'the main list leaves settled sessions out');
  assert.deepEqual(await ids(rig, '?settled=true'), [c.id, a.id], 'newest settled first');

  // The settled list pages by its own cursors, which the main list refuses, and the other way round.
  const first = await rig.list('?settled=true&limit=1');
  assert.deepEqual(
    first.sessions.map(({ id }) => id),
    [c.id],
  );
  assert.ok(first.nextCursor);
  const second = await rig.list(`?settled=true&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(
    second.sessions.map(({ id }) => id),
    [a.id],
  );
  assert.equal(second.nextCursor, null);
  assert.equal(second.sessions[0]?.settledAt, settled.settledAt);

  const crossed = await rig.api(`/v1/sessions?cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(await refusal(crossed), { status: 400, code: 'invalid_cursor' });
  await rig.create();
  const main = await rig.list('?limit=1');
  assert.ok(main.nextCursor);
  const back = await rig.api(`/v1/sessions?settled=true&cursor=${encodeURIComponent(main.nextCursor)}`);
  assert.equal(back.status, 400);

  const unsettled = await rig.putAway(a.id, 'unsettle');
  assert.equal(unsettled.settledAt, null);
  assert.equal((await rig.putAway(a.id, 'unsettle')).settledAt, null, 'unsettling again changes nothing');
  await waitFor(
    () => ids(rig, '?settled=true'),
    (rows) => rows.length === 1,
  );
  assert.deepEqual(await ids(rig, '?settled=true'), [c.id]);
  assert.ok((await ids(rig)).includes(a.id));
  assert.equal((await rig.row(a.id))?.settledAt, null);

  // A new message unsettles a session, while a retry of an operation sent before settling does not.
  const operationId = crypto.randomUUID();
  const receipt = await rig.accepted(await rig.send(b.id, 'First', operationId));
  await rig.settled(b.id);

  const { settledAt: bSettledAt } = await rig.putAway(b.id);
  assert.deepEqual(await rig.accepted(await rig.send(b.id, 'First', operationId)), receipt);
  assert.equal((await rig.session(b.id)).settledAt, bSettledAt, 'a retried receipt leaves it settled');

  await rig.accepted(await rig.send(b.id, 'Second'));
  assert.equal((await rig.session(b.id)).settledAt, null);
  await waitFor(
    () => ids(rig),
    (rows) => rows.includes(b.id),
  );
});

test('a chat that works is settled only once it is done', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();
  const answer = Promise.withResolvers<Response>();
  rig.setAnswer(() => answer.promise);

  try {
    const { id } = await rig.create();
    await rig.accepted(await rig.send(id, 'Take your time'));
    await waitFor(() => rig.bodies.length, Boolean);
    assert.deepEqual(await rig.putAwayRefusal(id), { status: 409, code: 'session_not_idle' });
    assert.equal((await rig.session(id)).settledAt, null);

    answer.resolve(modelAnswer(model.id));
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.ok((await rig.putAway(id)).settledAt);
  } finally {
    answer.resolve(modelAnswer(model.id));
  }
});

test('an answer the chat still owes its agent waits until the chat is unsettled', async () => {
  await using rig = await lifecycleRig({ DELIVERY_INTERVAL_MS: '50' });
  const { id } = await rig.create();
  const items = [{ question: 'Which cache?', header: 'Cache', options: [option('Redis'), option('LRU')] }];
  const ask = () => rig.run(id, 'Add caching', call('ask_user_question', { questions: items }));
  const decline = (question = '') => rig.api(`/v1/sessions/${id}/questions/${question}`, { decline: true });
  const key = (setting: Parameters<Credentials['saveModel']>[1]) =>
    rig.services().credentials.saveModel('anthropic', setting);
  const [first] = (await ask()).questions;

  // The model has no key, so the chat can't take the answer.
  key({ kind: 'disabled' });
  assert.equal((await decline(first?.id)).status, 200);
  assert.ok((await rig.putAway(id)).settledAt);
  const { length } = rig.bodies;
  key({ kind: 'api_key', key: 'fake-key-fake-key' });
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period across several 50ms delivery ticks confirming settled chat asks no model
  await setTimeout(300);
  await rig.restart();
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period after restart confirming settled chat stays settled and asks no model
  await setTimeout(300);
  assert.ok((await rig.session(id)).settledAt, 'it stays settled');
  assert.equal(rig.bodies.length, length, 'and asks no model');

  await rig.putAway(id, 'unsettle');
  assert.match(await waitFor(() => rig.bodies[length]), /User declined to answer/);
  await rig.settled(id);

  // Answering in a settled chat unsettles it, as a message does.
  const second = (await ask()).questions.at(-1);
  await rig.putAway(id);
  await decline(second?.id);
  assert.equal((await rig.session(id)).settledAt, null);
  await rig.settled(id);

  // A message brings what waits, too.
  const third = (await ask()).questions.at(-1);
  key({ kind: 'disabled' });
  await decline(third?.id);
  await rig.putAway(id);
  key({ kind: 'api_key', key: 'fake-key-fake-key' });
  const declined = () => rig.bodies.at(-1)?.match(/User declined to answer/g)?.length;
  assert.equal(declined(), 2);
  await rig.run(id, 'Go on');
  await waitFor(declined, (count) => count === 3);
});
