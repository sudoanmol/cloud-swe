/**
 * Path: server/test/archive.test.ts
 * Used by: pnpm test.
 * Purpose: Archiving and unarchiving a session: both idempotent, seen by live clients, moving its row between the main list and the archived one, each paged by its own cursors; a new message unarchives it, a retried old one doesn't.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, ListSessionsResponse, Session } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

async function archive(rig: Rig, id: string, action: 'archive' | 'unarchive' = 'archive') {
  const response = await rig.api(`/v1/sessions/${id}/${action}`, {}, 'POST');
  assert.equal(response.status, 200, await response.clone().text());

  return Session.parse(await response.json());
}

const list = async (rig: Rig, query = '') =>
  ListSessionsResponse.parse(await (await rig.api('/v1/sessions' + query)).json());

const ids = async (rig: Rig, query = '') => (await list(rig, query)).sessions.map(({ id }) => id);

test(
  'archiving moves a session to the archived list, newest archived first, and unarchiving moves it back',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const a = await rig.create();
      const b = await rig.create();
      const c = await rig.create();
      const events = await rig.events(a.id);
      await events.next();

      const archived = await archive(rig, a.id);
      assert.ok(archived.archivedAt);
      assert.equal(
        (await events.until((state) => state.session.archivedAt !== null)).session.archivedAt,
        archived.archivedAt,
      );
      assert.equal((await archive(rig, a.id)).archivedAt, archived.archivedAt, 'archiving again keeps the first time');
      assert.equal((await rig.session(a.id)).archivedAt, archived.archivedAt);
      events.close();

      await archive(rig, c.id);
      await waitFor(
        () => ids(rig),
        (main) => main.length === 1,
      );
      assert.deepEqual(await ids(rig), [b.id], 'the main list leaves archived sessions out');
      assert.deepEqual(await ids(rig, '?archived=true'), [c.id, a.id], 'newest archived first');

      // The archived list pages by its own cursors, which the main list refuses, and the other way round.
      const first = await list(rig, '?archived=true&limit=1');
      assert.deepEqual(
        first.sessions.map(({ id }) => id),
        [c.id],
      );
      assert.ok(first.nextCursor);
      const second = await list(rig, `?archived=true&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
      assert.deepEqual(
        second.sessions.map(({ id }) => id),
        [a.id],
      );
      assert.equal(second.nextCursor, null);
      assert.equal(second.sessions[0]?.archivedAt, archived.archivedAt);

      const crossed = await rig.api(`/v1/sessions?cursor=${encodeURIComponent(first.nextCursor)}`);
      assert.equal(crossed.status, 400);
      assert.equal(ApiError.parse(await crossed.json()).error.code, 'invalid_cursor');
      await rig.create();
      const main = await list(rig, '?limit=1');
      assert.ok(main.nextCursor);
      const back = await rig.api(`/v1/sessions?archived=true&cursor=${encodeURIComponent(main.nextCursor)}`);
      assert.equal(back.status, 400);
      assert.equal((await rig.api('/v1/sessions?archived=maybe')).status, 400);

      const unarchived = await archive(rig, a.id, 'unarchive');
      assert.equal(unarchived.archivedAt, null);
      assert.equal((await archive(rig, a.id, 'unarchive')).archivedAt, null, 'unarchiving again changes nothing');
      await waitFor(
        () => ids(rig, '?archived=true'),
        (rows) => rows.length === 1,
      );
      assert.deepEqual(await ids(rig, '?archived=true'), [c.id]);
      assert.ok((await ids(rig)).includes(a.id));
      assert.equal((await list(rig)).sessions.find(({ id }) => id === a.id)?.archivedAt, null);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a new message unarchives the session; a retry of one sent before archiving does not',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const operationId = crypto.randomUUID();
      const receipt = await rig.accepted(await rig.send(session.id, 'First', operationId));
      await rig.settled(session.id);

      const { archivedAt } = await archive(rig, session.id);
      assert.deepEqual(await rig.accepted(await rig.send(session.id, 'First', operationId)), receipt);
      assert.equal((await rig.session(session.id)).archivedAt, archivedAt, 'a retried receipt leaves it archived');

      await rig.accepted(await rig.send(session.id, 'Second'));
      assert.equal((await rig.session(session.id)).archivedAt, null);
      await waitFor(
        () => ids(rig),
        (main) => main.includes(session.id),
      );
      assert.deepEqual(await ids(rig, '?archived=true'), []);
    } finally {
      await rig.close();
    }
  },
);
