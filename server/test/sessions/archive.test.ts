import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model, refusal, waitFor } from '../support/rig.ts';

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

test('archiving a session does not stop its run', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();
  const answer = Promise.withResolvers<Response>();
  rig.setAnswer(() => answer.promise);

  try {
    const { id } = await rig.create();
    const { runId } = await rig.accepted(await rig.send(id, 'Take your time'));
    await waitFor(() => rig.bodies.length, Boolean);
    await rig.archive(id);
    answer.resolve(modelAnswer(model.id, [], { text: 'Finished anyway' }));
    assert.deepEqual((await rig.settled(id)).run, { kind: 'completed', runId });
    const listed = await waitFor(
      () => rig.list('?archived=true'),
      ({ sessions }) => sessions[0]?.run.kind === 'completed',
    );
    assert.equal(listed.sessions[0]?.preview, 'Finished anyway');
  } finally {
    answer.resolve(modelAnswer(model.id));
  }
});
