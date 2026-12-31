import assert from 'node:assert/strict';
import test from 'node:test';

import { type Session, type SessionSummary } from '@cloud-swe/protocol';

import { SessionStore, SUBAGENT } from '../../src/harness/session-store.ts';
import { adopt } from '../../src/harness/threads.ts';
import { Refusal } from '../../src/lib/errors.ts';
import { cursorOf, listSessions, readCursor } from '../../src/sessions/list.ts';
import { baseRepo, memoryDb } from '../support/fakes.ts';
import { holdModel } from '../support/held-rig.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { generatedTitle, modelAnswer } from '../support/model-answer.ts';
import { askKey, askQuestion, headers, model, refusal, waitFor } from '../support/rig.ts';
import { testServer } from '../support/server.ts';
import { rowId, writeRow } from '../support/stored-rows.ts';

/** The row says what the session's own view does. */
function assertSameAs(row: SessionSummary, session: Session) {
  const { questions, secretRequests } = session;
  const open = [...questions, ...secretRequests].filter(({ state }) => state === 'pending').length;

  assert.equal(row.openRequests, open);

  for (const field of ['id', 'title', 'activeConversationId', 'settledAt', 'createdAt', 'updatedAt'] as const)
    assert.equal(row[field], session[field], field);
  assert.deepEqual(row.run, session.run);
}

const ids = ({ sessions }: { sessions: SessionSummary[] }) => sessions.map(({ id }) => id);

test('each list is newest first, ties by ID, pages by position, and leaves out a row that no longer reads', () => {
  const db = memoryDb();
  writeRow(db, 1);
  writeRow(db, 2, { updatedAt: '2026-12-03T00:00:00.000Z' });
  writeRow(db, 3, { updatedAt: '2026-12-01T00:00:00.000Z' });
  writeRow(db, 4, { settledAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z' });
  writeRow(db, 5, { settledAt: '2026-12-06T00:00:00.000Z' });

  const first = listSessions(db, 'activity', { limit: 2 });
  assert.deepEqual(ids(first), [rowId(2), rowId(3)]);
  const after = readCursor('activity', cursorOf('activity', first.next) ?? '');
  const second = listSessions(db, 'activity', { after, limit: 2 });
  assert.deepEqual([ids(second), second.next], [[rowId(1)], undefined]);

  // A settled session is only in the settled list, by when it was settled.
  const settled = listSessions(db, 'settled', { limit: 1 });
  assert.deepEqual(ids(settled), [rowId(5)]);
  assert.deepEqual(ids(listSessions(db, 'settled', { after: settled.next, limit: 1 })), [rowId(4)]);
  assert.throws(() => readCursor('settled', cursorOf('activity', first.next) ?? ''), Refusal);

  // One bad row takes only itself out, and the page's end still moves past it.
  db.sql.query(`UPDATE sessions SET record = '{"settledAt":null}' WHERE id = ?`).run(rowId(2));
  const past = listSessions(db, 'activity', { limit: 1 });
  assert.deepEqual(ids(past), []);
  assert.deepEqual(ids(listSessions(db, 'activity', { after: past.next, limit: 1 })), [rowId(3)]);
  db.close();
});

test('a list can hold the chats of one repository, or those of none, with subagents by the one they work in', () => {
  const db = memoryDb();
  const url = 'https://github.com/octo/hello';
  writeRow(db, 1, { repo: 'octo/hello' });
  writeRow(db, 2, { repo: 'octo/other' });
  writeRow(db, 3);
  writeRow(db, 4);
  db.sql.query('UPDATE sessions SET parent_session_id = ?, role = ? WHERE id = ?').run(rowId(1), SUBAGENT, rowId(4));
  const of = (repo: string | null) => listSessions(db, 'activity', { limit: 10, repo }).sessions;

  assert.deepEqual(
    of(url).map(({ id, parentId, baseRepo }) => [id, parentId, baseRepo?.name]),
    [
      [rowId(4), rowId(1), 'octo/hello'],
      [rowId(1), null, 'octo/hello'],
    ],
  );
  assert.deepEqual(
    of(null).map(({ id }) => id),
    [rowId(3)],
  );
  db.close();
});

test('whoever shows the list hears of every write that changes a row, its base repository included', () => {
  const db = memoryDb();
  writeRow(db, 1);
  writeRow(db, 2);
  adopt(db, rowId(2), rowId(1), SUBAGENT);
  const heard: string[] = [];
  const stop = db.onListChange((id) => heard.push(id));
  const store = new SessionStore(db, rowId(2));
  const heardOf = (write: () => void) => {
    write();

    return heard.splice(0).toSorted();
  };

  // Both work in one sandbox, so both rows show its base.
  assert.deepEqual(
    heardOf(() => store.saveRepos(baseRepo('https://github.com/octo/hello', 'hello'))),
    [rowId(1), rowId(2)],
  );
  assert.deepEqual(
    heardOf(() => store.changeSession({ title: 'Renamed' })),
    [rowId(2)],
  );
  assert.deepEqual(
    heardOf(() => store.setAwake(true)),
    [],
    'no row shows it',
  );
  assert.deepEqual(
    heardOf(() => store.deleteSession()),
    [rowId(2)],
  );
  stop();
  assert.deepEqual(
    heardOf(() => new SessionStore(db, rowId(1)).changeSession({ title: 'Renamed' })),
    [],
  );
  db.close();
});

test('the list follows each session by its own writes, newest activity first, and never opens a session', async () => {
  await using rig = await lifecycleRig();
  const held = holdModel(rig);

  const list = async () => (await rig.list()).sessions;

  const until = async (id: string, done: (summary: SessionSummary) => boolean) =>
    waitFor(async () => {
      const summary = await rig.row(id);

      return summary && done(summary) ? summary : undefined;
    });

  try {
    await rig.api('/v1/environments/dev', {}, 'PUT');
    const a = await rig.create();
    const b = await rig.create('dev');
    const c = await rig.create();
    assert.deepEqual(
      (await list()).map(({ id }) => id),
      [c.id, b.id, a.id],
      'a new session is listed at once, newest first',
    );

    // A run the model holds open: the list says running, with the first message as preview, and as title until the
    // title model's answer replaces it.
    const receipt = await rig.accepted(await rig.send(a.id, 'Fix the flaky test\nin the parser'));

    const running = await until(a.id, (summary) => summary.run.kind === 'running');
    assert.ok(['Fix the flaky test', generatedTitle('Fix the flaky test')].includes(running.title ?? ''));
    await until(a.id, (summary) => summary.title === generatedTitle('Fix the flaky test'));
    assert.equal(running.preview, 'Fix the flaky test in the parser');
    assert.equal(running.openRequests, 0);
    assert.equal((await list())[0]?.id, a.id, 'its message moved it to the top');

    // It finishes with no client connected: only the list is read.
    (await held.call(0)).finish(modelAnswer(model.id, [], { text: 'All  tests\npass now' }));
    const finished = await until(a.id, (summary) => summary.run.kind === 'completed');
    assert.deepEqual(finished.run, { kind: 'completed', runId: receipt.runId });
    assert.equal(finished.preview, 'All tests pass now');
    assert.ok(finished.updatedAt > running.createdAt);
    rig.setAnswer(undefined);

    // Open questions and secret requests both count toward openRequests.
    await rig.accepted(await rig.send(b.id, 'Pick a cache', undefined, askQuestion()));
    await until(b.id, (summary) => summary.openRequests === 1 && summary.run.kind === 'completed');
    await rig.accepted(await rig.send(b.id, 'Need key', undefined, askKey()));
    const bothOpen = await until(b.id, (summary) => summary.openRequests === 2 && summary.run.kind === 'completed');
    const fullB = await rig.session(b.id);
    assertSameAs(bothOpen, fullB);

    const [asked] = fullB.questions;
    assert.ok(asked);
    const answered = await rig.api(`/v1/sessions/${b.id}/questions/${asked.id}`, { decline: true });
    assert.equal(answered.status, 200, await answered.clone().text());
    await until(b.id, (summary) => summary.openRequests === 1);

    // A rename moves the title, not the order: activity is the newest message.
    const order = (await list()).map(({ id }) => id);
    await rig.update(c.id, { title: 'Release notes' });
    await until(c.id, (summary) => summary.title === 'Release notes');
    assert.deepEqual(
      (await list()).map(({ id }) => id),
      order,
    );

    // Paging walks every row once, in order, and a restarted server lists the same.
    const rows = await list();
    await rig.restart();
    assert.deepEqual(await list(), rows);
    const pages: string[] = [];
    let cursor: string | null = null;

    do {
      const page = await rig.list(cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : '?limit=1');
      pages.push(...page.sessions.map(({ id }) => id));
      cursor = page.nextCursor;
    } while (cursor);

    assert.deepEqual(pages, order);
  } finally {
    held.release();
  }
});

test('a list row is the summary of the full session view, with a question and a secret request open', async () => {
  await using rig = await lifecycleRig();

  await rig.api('/v1/environments/dev', {}, 'PUT');
  const session = await rig.create('dev');

  // One request of each kind the row counts.
  for (const call of [askQuestion(), askKey()]) {
    await rig.run(session.id, 'Ship it', call);
  }

  const row = await waitFor(async () => {
    const found = await rig.row(session.id);

    return found?.openRequests === 2 && found.run.kind === 'completed' ? found : undefined;
  });

  const full = await rig.session(session.id);
  assert.equal(full.questions.length, 1);
  assert.equal(full.secretRequests.length, 1);
  assertSameAs(row, full);
});

const id = crypto.randomUUID();
const conversation = `/v1/sessions/${id}/conversations/1`;
const operationId = crypto.randomUUID();

// Every route under /v1/sessions, with a body and query each would accept.
const routes: Array<[method: string, path: string, body?: object]> = [
  ['GET', '/v1/sessions'],
  ['POST', '/v1/sessions', { operationId }],
  ['GET', '/v1/sessions/search?query=cache'],
  ['GET', `/v1/sessions/${id}`],
  ['PATCH', `/v1/sessions/${id}`, { title: 'Named' }],
  ['DELETE', `/v1/sessions/${id}`],
  ['POST', `/v1/sessions/${id}/settle`],
  ['POST', `/v1/sessions/${id}/unsettle`],
  ['POST', `${conversation}/messages`, { operationId, text: 'Hello' }],
  ['POST', `${conversation}/cancel`, { operationId, runId: operationId }],
  ['POST', `${conversation}/rewind`, { operationId, before: '1' }],
  ['GET', `${conversation}/history`],
  ['POST', `/v1/sessions/${id}/questions/${operationId}`, { decline: true }],
  ['POST', `/v1/sessions/${id}/secret-requests/${operationId}`, { decline: true }],
  ['GET', `/v1/sessions/${id}/background-commands/${operationId}/output`],
  ['POST', `/v1/sessions/${id}/background-commands/${operationId}/stop`],
  ['GET', `/v1/sessions/${id}/files?path=src`],
  ['GET', `/v1/sessions/${id}/files/search?query=main`],
  ['GET', `/v1/sessions/${id}/files/content?path=README.md`],
  ['GET', `/v1/sessions/${id}/changes`],
  ['GET', `/v1/sessions/${id}/changes/refs`],
];

test('session routes need sign-in, keep the body limit, and an unknown session stores nothing', async () => {
  await using server = await testServer();

  for (const [method, path, body] of routes) {
    const init = { method, body: body && JSON.stringify(body) };
    const json = { 'Content-Type': 'application/json' };
    const anonymous = await fetch(server.url(path), { ...init, headers: json });

    assert.equal(anonymous.status, 401, `${method} ${path} without sign-in`);

    if (body) {
      const oversized = await fetch(server.url(path), { method, headers, body: 'x'.repeat(128 * 1024 + 1) });

      assert.equal(oversized.status, 413, `${method} ${path} with an oversized body`);
    }

    // Only the routes below are one session's.
    if (!path.startsWith(`/v1/sessions/${id}`)) continue;

    // For a session that doesn't exist, the 404 comes before a bad body or query. Every query schema is strict, so
    // `limit=0` alone is a bad query for each route that reads one.
    const bad = body ? { method, body: '{"unexpected":true}' } : { method };
    const badPath = body ? path : `${path.split('?')[0] ?? path}?limit=0`;
    const refused = await fetch(server.url(badPath), { ...bad, headers });

    assert.equal(refused.status, 404, `${method} ${path} for an unknown session, with a bad request`);
    const unknown = await fetch(server.url(path), { ...init, headers });
    assert.deepEqual(
      await refusal(unknown),
      { status: 404, code: 'session_not_found' },
      `${method} ${path} for an unknown session`,
    );
  }

  for (const table of ['sessions', 'conversations', 'inputs'])
    assert.equal(server.services().db.sql.query(`SELECT 1 FROM ${table}`).get(), null, `no row in ${table}`);
});
