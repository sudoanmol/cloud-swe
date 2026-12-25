import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse } from '@cloud-swe/protocol';
import { SearchSessionsResponse } from '@cloud-swe/protocol/search';

import { png, upload } from '../support/images.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { headers, refusal, waitFor } from '../support/rig.ts';

/** The session's folder of images, if it has one. */
const images = async (rig: Rig, id: string) =>
  (await readdir(join(rig.dataDir, 'attachments'))).filter((name) => name === id);

/** The tables with a row of the session's. */
function tables(rig: Rig, id: string): string[] {
  const { sql } = rig.services().db;

  return sql
    .query<{ name: string }, []>(
      `SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'session_id'`,
    )
    .all()
    .flatMap(({ name }) => (sql.query(`SELECT 1 FROM "${name}" WHERE session_id = ?`).get(id) ? [name] : []));
}

/** Representative routes across a session's read, write, stream and attachment surfaces. */
function sessionRoutes(id: string): Array<[method: string, path: string, body?: object]> {
  const conversation = `/v1/sessions/${id}/conversations/1`;
  const operationId = crypto.randomUUID();

  return [
    ['GET', `/v1/sessions/${id}`],
    ['POST', `${conversation}/messages`, { operationId, text: 'Hello' }],
    ['GET', `${conversation}/snapshot`],
    ['GET', `${conversation}/events`],
    ['GET', `/v1/sessions/${id}/attachments/${operationId}`],
  ];
}

test('past its retention an archived session is gone: every route 404s, and its rows, images and sandbox are deleted', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '10' });

  const operationId = crypto.randomUUID();
  const created = await rig.createResponse(operationId);
  assert.equal(created.status, 201);
  const { session: running } = CreateSessionResponse.parse(await created.json());
  await rig.services().workspaces.idle();
  const paused = await rig.create();
  const vanished = await rig.create();
  const recent = await rig.create();
  const kept = await rig.create();

  const attachmentId = crypto.randomUUID();
  assert.equal((await upload(rig.base(), running.id, attachmentId, png(10, 10))).status, 201);
  assert.equal((await upload(rig.base(), running.id, attachmentId, png(10, 10), 'image/png', true)).status, 201);
  await rig.update(running.id, { title: 'Doomed title' });

  const found = async () =>
    SearchSessionsResponse.parse(await (await rig.api('/v1/sessions/search?query=Doomed')).json()).results.map(
      ({ session }) => session.id,
    );

  // Each is there while the session exists, so finding nothing after the deletion means something.
  assert.deepEqual(await found(), [running.id]);
  assert.equal((await images(rig, running.id)).length, 1);
  assert.ok(tables(rig, running.id).includes('conversations'));

  // One sandbox runs, one is paused, and one is already gone at the provider.
  assert.equal((await rig.sandbox(paused.workspace.id, '/stop', '{}')).status, 200);
  assert.equal((await rig.sandbox(vanished.workspace.id, '', undefined, 'DELETE')).status, 200);

  const doomed = [running, paused, vanished];

  for (const session of doomed) await rig.retire(session.id);
  await rig.archive(recent.id);
  await rig.services().sweep();

  for (const session of doomed) {
    for (const [method, path, body] of sessionRoutes(session.id)) {
      const response = await fetch(new URL(path, rig.base()), {
        method,
        headers,
        body: body && JSON.stringify(body),
      });

      assert.equal(response.status, 404, `${method} ${path}`);
      assert.deepEqual(await refusal(response), { status: 404, code: 'session_not_found' });
    }

    assert.equal((await upload(rig.base(), session.id, crypto.randomUUID(), png(10, 10))).status, 404);
    assert.deepEqual(await images(rig, session.id), []);
    assert.deepEqual(tables(rig, session.id), ['creations'], 'only what answers a repeated create');
    assert.equal(await rig.boxState(session.workspace.id), 'deleted');
  }

  const replayed = await rig.createResponse(operationId);
  assert.deepEqual(
    await refusal(replayed),
    { status: 404, code: 'session_not_found' },
    'a replayed create never brings it back',
  );

  const listed = async (query: string) => (await rig.list(query)).sessions.map(({ id }) => id);

  assert.deepEqual(await listed(''), [kept.id]);
  assert.deepEqual(await listed('?archived=true'), [recent.id], 'one archived a moment ago is kept');
  assert.deepEqual(await found(), [], 'a deleted session is never found by search');
  assert.equal((await rig.session(kept.id)).workspace.state, 'running', 'a session never archived is untouched');
});

test('deleting a session mid-run stops the run: the model is asked nothing more, and its command ends', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  await rig.accepted(await rig.send(session.id, 'Wait a while', undefined, rig.bash('sleep 120')));
  await waitFor(() => rig.dispatches()[0]);
  await rig.retire(session.id);
  assert.equal((await rig.session(session.id)).run.kind, 'running', 'archiving alone leaves the run going');

  const asked = rig.bodies.length;
  await rig.services().sweep();
  assert.equal(await rig.boxState(session.workspace.id), 'deleted', 'the command ended with its sandbox');
  // A quiet period: an aborted run must not ask the model again, as a run whose command was lost would.
  await setTimeout(1200);
  assert.equal(rig.bodies.length, asked);
  assert.deepEqual(tables(rig, session.id), ['creations'], 'only what answers a repeated create');
});

test('a failed sandbox delete is tried again by the next sweep, and images no session owns go at the next start', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const kept = await rig.create();
  await rig.retire(session.id);
  rig.setIntercept(({ method }) => (method === 'DELETE' ? new Response('down', { status: 503 }) : undefined));
  await rig.services().sweep();

  // The session is gone at once, while its sandbox waits.
  assert.equal((await rig.api(`/v1/sessions/${session.id}`)).status, 404);
  assert.equal(await rig.boxState(session.workspace.id), 'running');

  // As a crash between a session's row and its files leaves them.
  const orphan = crypto.randomUUID();

  await rig.restart(async () => {
    await mkdir(join(rig.dataDir, 'attachments', orphan));
    await writeFile(join(rig.dataDir, 'attachments', orphan, 'image.model'), 'left over');
  });

  assert.deepEqual(await images(rig, orphan), []);

  rig.setIntercept(() => undefined);
  await rig.services().sweep();
  assert.equal(await rig.boxState(session.workspace.id), 'deleted');
  assert.equal((await rig.session(kept.id)).workspace.state, 'running');
});

test('a message racing the deletion is either refused with 404 or keeps the session, never admitted and then deleted', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '10' });

  // Each session's message is sent its own moment after the sweep starts or before it, the timing under test.
  const leads = [200, 20, 5, 0, -5, -20, -200];
  const attempts = [];

  for (const lead of leads) attempts.push({ lead, session: await rig.create() });

  for (const [index, { lead, session }] of attempts.entries()) {
    await rig.retire(session.id);
    const sending = setTimeout(Math.max(0, -lead)).then(() => rig.send(session.id, 'Still here'));
    // The head start is what this test varies.
    await setTimeout(Math.max(0, lead));
    await rig.services().sweep();
    const response = await sending;

    if (response.status === 202) {
      assert.equal((await rig.session(session.id)).archivedAt, null, 'an admitted message unarchives it');
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      assert.equal(await rig.boxState(session.workspace.id), 'running');
    } else {
      assert.deepEqual(await refusal(response), { status: 404, code: 'session_not_found' });
      assert.equal(await rig.boxState(session.workspace.id), 'deleted');
    }

    if (index === 0) assert.equal(response.status, 202, 'a message well before the sweep keeps the session');

    if (index === leads.length - 1) assert.equal(response.status, 404, 'a message well after it is refused');
  }
});
