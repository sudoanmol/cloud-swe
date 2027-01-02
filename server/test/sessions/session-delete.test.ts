import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse } from '@cloud-swe/protocol';
import { SearchSessionsResponse } from '@cloud-swe/protocol/search';

import { download, realPng, upload } from '../support/images.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { conversationTopic } from '../support/live-client.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { headers, model, refusal } from '../support/rig.ts';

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

/** Representative routes across a session's read, write and attachment surfaces. */
function sessionRoutes(id: string): Array<[method: string, path: string, body?: object]> {
  const conversation = `/v1/sessions/${id}/conversations/1`;
  const operationId = crypto.randomUUID();

  return [
    ['GET', `/v1/sessions/${id}`],
    ['POST', `${conversation}/messages`, { operationId, text: 'Hello' }],
    ['GET', `/v1/sessions/${id}/attachments/${operationId}`],
  ];
}

test('a deleted session is gone: every route 404s, and its rows, images and sandbox are deleted', async () => {
  await using rig = await lifecycleRig();

  const operationId = crypto.randomUUID();
  const created = await rig.createResponse(operationId);
  assert.equal(created.status, 201);
  const { session: running } = CreateSessionResponse.parse(await created.json());
  await rig.services().workspaces.idle();
  const paused = await rig.create();
  const vanished = await rig.create();
  const settled = await rig.create();
  const kept = await rig.create();

  const attachmentId = crypto.randomUUID();
  assert.equal((await upload(rig.base(), attachmentId, realPng(10, 10))).status, 201);
  await rig.accepted(await rig.submit(running.id, { text: 'Look', attachments: [attachmentId] }));
  await rig.settled(running.id);
  await rig.update(running.id, { title: 'Doomed title' });

  const found = async () =>
    SearchSessionsResponse.parse(await (await rig.api('/v1/sessions/search?query=Doomed')).json()).results.map(
      ({ session }) => session.id,
    );

  // Each is there while the session exists, so finding nothing after the deletion means something.
  assert.deepEqual(await found(), [running.id]);
  assert.equal((await images(rig, running.id)).length, 1);
  assert.equal((await download(rig.base(), running.id, attachmentId)).status, 200);
  assert.ok(tables(rig, running.id).includes('conversations'));

  // One sandbox runs, one is paused, and one is already gone at the provider.
  assert.equal((await rig.sandbox(paused.workspace.id, '/stop', '{}')).status, 200);
  assert.equal((await rig.sandbox(vanished.workspace.id, '', undefined, 'DELETE')).status, 200);

  const doomed = [running, paused, vanished];
  const live = await rig.live();
  live.follow(conversationTopic(running.id, '1'));
  assert.equal((await live.read()).kind, 'conversation');

  await rig.putAway(settled.id);
  for (const session of doomed) await rig.remove(session.id);
  await rig.services().sweep();
  // Whoever follows it hears that it is gone, and so does whoever tries to.
  const gone = { kind: 'ended', id: 1, code: 'session_not_found' };
  let last = await live.read();
  while (last.kind === 'conversation') last = await live.read();
  assert.deepEqual(last, gone);
  live.follow(conversationTopic(running.id, '1'));
  assert.deepEqual(await live.read(), gone);
  live.close();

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
  assert.deepEqual(await listed('?settled=true'), [settled.id], 'a settled one is kept');
  assert.deepEqual(await found(), [], 'a deleted session is never found by search');
  assert.equal((await rig.session(kept.id)).workspace.state, 'running', 'another session is untouched');
});

test('a failed sandbox delete is tried again by the next sweep, and images no session owns go at the next start', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const kept = await rig.create();
  rig.setIntercept(({ method }) => (method === 'DELETE' ? new Response('down', { status: 503 }) : undefined));
  await rig.remove(session.id);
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

test('a message racing the deletion is refused with 404, or it keeps the session, whose deletion is then refused', async () => {
  await using rig = await lifecycleRig();
  const answers = Promise.withResolvers<void>();

  // A chat that took the message works for as long as the race goes on.
  rig.setAnswer(async () => {
    await answers.promise;

    return modelAnswer(model.id);
  });

  // How long before the deletion each session's message is sent. Between the two that are in order, either may win.
  const leads = [Infinity, 20, 5, 0, -5, -20, -Infinity];
  const kept: string[] = [];

  for (const lead of leads) {
    const { id } = await rig.create();
    const send = () => rig.send(id, 'Still here');
    const remove = () => rig.api(`/v1/sessions/${id}`, {}, 'DELETE');
    const [begin, follow] = lead < 0 ? [remove, send] : [send, remove];
    const first = begin();
    // oxlint-disable-next-line tests/no-real-time-wait -- varies head start between racing message and deletion requests
    await (Number.isFinite(lead) ? setTimeout(Math.abs(lead)) : first);
    const second = follow();
    const [message, deletion] = await Promise.all(lead < 0 ? [second, first] : [first, second]);

    if (message.status === 202) {
      assert.deepEqual(await refusal(deletion), { status: 409, code: 'session_not_idle' });
      kept.push(id);
    } else {
      assert.equal(deletion.status, 204);
      assert.deepEqual(await refusal(message), { status: 404, code: 'session_not_found' });
    }

    if (lead === Infinity) assert.equal(message.status, 202, 'a message before the deletion keeps the session');
    if (lead === -Infinity) assert.equal(message.status, 404, 'a message after it is refused');
  }

  answers.resolve();
  for (const id of kept) assert.equal((await rig.settled(id)).run.kind, 'completed');
});
