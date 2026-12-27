import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import type { Credentials } from '../../src/account/credentials.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { call, model, option, refusal, waitFor } from '../support/rig.ts';

const ids = async (rig: Rig, query = '') => (await rig.list(query)).sessions.map(({ id }) => id);

test('archiving moves a session to the archived list, newest archived first, and unarchiving moves it back', async () => {
  await using rig = await lifecycleRig();

  const a = await rig.create();
  const b = await rig.create();
  const c = await rig.create();
  const events = await rig.events(a.id);
  await events.next();

  const archived = await rig.archive(a.id);
  assert.ok(archived.archivedAt);
  assert.equal(
    (await events.until((state) => state.session.archivedAt !== null)).session.archivedAt,
    archived.archivedAt,
  );
  assert.equal((await rig.archive(a.id)).archivedAt, archived.archivedAt, 'archiving again keeps the first time');
  assert.equal((await rig.session(a.id)).archivedAt, archived.archivedAt);
  events.close();

  await rig.archive(c.id);
  await waitFor(
    () => ids(rig),
    (main) => main.length === 1,
  );
  assert.deepEqual(await ids(rig), [b.id], 'the main list leaves archived sessions out');
  assert.deepEqual(await ids(rig, '?archived=true'), [c.id, a.id], 'newest archived first');

  // The archived list pages by its own cursors, which the main list refuses, and the other way round.
  const first = await rig.list('?archived=true&limit=1');
  assert.deepEqual(
    first.sessions.map(({ id }) => id),
    [c.id],
  );
  assert.ok(first.nextCursor);
  const second = await rig.list(`?archived=true&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(
    second.sessions.map(({ id }) => id),
    [a.id],
  );
  assert.equal(second.nextCursor, null);
  assert.equal(second.sessions[0]?.archivedAt, archived.archivedAt);

  const crossed = await rig.api(`/v1/sessions?cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(await refusal(crossed), { status: 400, code: 'invalid_cursor' });
  await rig.create();
  const main = await rig.list('?limit=1');
  assert.ok(main.nextCursor);
  const back = await rig.api(`/v1/sessions?archived=true&cursor=${encodeURIComponent(main.nextCursor)}`);
  assert.equal(back.status, 400);

  const unarchived = await rig.archive(a.id, 'unarchive');
  assert.equal(unarchived.archivedAt, null);
  assert.equal((await rig.archive(a.id, 'unarchive')).archivedAt, null, 'unarchiving again changes nothing');
  await waitFor(
    () => ids(rig, '?archived=true'),
    (rows) => rows.length === 1,
  );
  assert.deepEqual(await ids(rig, '?archived=true'), [c.id]);
  assert.ok((await ids(rig)).includes(a.id));
  assert.equal((await rig.row(a.id))?.archivedAt, null);

  // A new message unarchives a session, while a retry of an operation sent before archiving does not.
  const operationId = crypto.randomUUID();
  const receipt = await rig.accepted(await rig.send(b.id, 'First', operationId));
  await rig.settled(b.id);

  const { archivedAt: bArchivedAt } = await rig.archive(b.id);
  assert.deepEqual(await rig.accepted(await rig.send(b.id, 'First', operationId)), receipt);
  assert.equal((await rig.session(b.id)).archivedAt, bArchivedAt, 'a retried receipt leaves it archived');

  await rig.accepted(await rig.send(b.id, 'Second'));
  assert.equal((await rig.session(b.id)).archivedAt, null);
  await waitFor(
    () => ids(rig),
    (rows) => rows.includes(b.id),
  );
});

test('a chat that works is archived only once it is done', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();
  const answer = Promise.withResolvers<Response>();
  rig.setAnswer(() => answer.promise);

  try {
    const { id } = await rig.create();
    await rig.accepted(await rig.send(id, 'Take your time'));
    await waitFor(() => rig.bodies.length, Boolean);
    assert.deepEqual(await rig.archiveRefusal(id), { status: 409, code: 'session_not_idle' });
    assert.equal((await rig.session(id)).archivedAt, null);

    answer.resolve(modelAnswer(model.id));
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.ok((await rig.archive(id)).archivedAt);
  } finally {
    answer.resolve(modelAnswer(model.id));
  }
});

test('an answer the chat still owes its agent waits until the chat is out of the archive', async () => {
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
  assert.ok((await rig.archive(id)).archivedAt);
  const { length } = rig.bodies;
  key({ kind: 'api_key', key: 'fake-key-fake-key' });
  await setTimeout(300);
  await rig.restart();
  await setTimeout(300);
  assert.ok((await rig.session(id)).archivedAt, 'it stays in the archive');
  assert.equal(rig.bodies.length, length, 'and asks no model');

  await rig.archive(id, 'unarchive');
  assert.match(await waitFor(() => rig.bodies[length]), /User declined to answer/);
  await rig.settled(id);

  // Answering in the archive takes the chat out of it, as a message does.
  const second = (await ask()).questions.at(-1);
  await rig.archive(id);
  await decline(second?.id);
  assert.equal((await rig.session(id)).archivedAt, null);
  await rig.settled(id);

  // A message brings what waits, too.
  const third = (await ask()).questions.at(-1);
  key({ kind: 'disabled' });
  await decline(third?.id);
  await rig.archive(id);
  key({ kind: 'api_key', key: 'fake-key-fake-key' });
  const declined = () => rig.bodies.at(-1)?.match(/User declined to answer/g)?.length;
  assert.equal(declined(), 2);
  await rig.run(id, 'Go on');
  await waitFor(declined, (count) => count === 3);
});
