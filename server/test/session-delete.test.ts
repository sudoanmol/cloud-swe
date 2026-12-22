/**
 * Path: server/test/session-delete.test.ts
 * Used by: bun run test.
 * Purpose: The sweep deletes a session archived longer ago than its retention: every route answers 404, its Pi file, images and sandbox (running, paused or already gone) are deleted, a run in progress stops, a replayed create can't bring it back, a failed sandbox delete is tried again even after a restart, and files a crash left behind go at the next start.
 */

import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ApiError, CreateSessionResponse, ListSessionsResponse } from '@cloud-swe/protocol';
import { SearchSessionsResponse } from '@cloud-swe/protocol/search';

import { png } from './images.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { headers, waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

const upload = (rig: Rig, sessionId: string, attachmentId: string, original = false) =>
  fetch(new URL(`/v1/sessions/${sessionId}/attachments/${attachmentId}${original ? '/original' : ''}`, rig.base()), {
    method: 'PUT',
    headers: { Authorization: headers.Authorization, 'Content-Type': 'image/png' },
    body: png(10, 10),
  });

async function archive(rig: Rig, id: string) {
  const response = await rig.api(`/v1/sessions/${id}/archive`, {}, 'POST');
  assert.equal(response.status, 200, await response.clone().text());
}

/** Archives the session as if its retention had passed since. */
async function expire(rig: Rig, id: string) {
  await archive(rig, id);
  const store = rig.store(id);
  store.saveSession({ ...store.requireSession(), archivedAt: new Date(0).toISOString() });
}

/** The names in one of the server's folders, `sessions` or `attachments`, that belong to the session. */
const files = async (rig: Rig, folder: string, id: string) =>
  (await readdir(join(rig.dataDir, folder))).filter((name) => name.startsWith(id));

const errorCode = async (response: Response) => ApiError.parse(await response.json()).error.code;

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

test(
  'past its retention an archived session is gone: every route 404s, and its files and sandbox are deleted',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '10' });

    try {
      const operationId = crypto.randomUUID();
      const created = await rig.createResponse(operationId);
      assert.equal(created.status, 201);
      const { session: running } = CreateSessionResponse.parse(await created.json());
      const paused = await rig.create();
      const vanished = await rig.create();
      const recent = await rig.create();
      const kept = await rig.create();

      const attachmentId = crypto.randomUUID();
      assert.equal((await upload(rig, running.id, attachmentId)).status, 201);
      assert.equal((await upload(rig, running.id, attachmentId, true)).status, 201);
      assert.equal((await rig.api(`/v1/sessions/${running.id}`, { title: 'Doomed title' }, 'PATCH')).status, 200);

      const found = async () =>
        SearchSessionsResponse.parse(await (await rig.api('/v1/sessions/search?query=Doomed')).json()).results.map(
          ({ session }) => session.id,
        );

      // Each is there while the session exists, so finding nothing after the deletion means something.
      assert.deepEqual(await found(), [running.id]);
      assert.equal((await files(rig, 'attachments', running.id)).length, 1);
      assert.ok((await files(rig, 'sessions', running.id)).length > 0);

      // One sandbox runs, one is paused, and one is already gone at the provider.
      assert.equal((await rig.sandbox(paused.workspace.id, '/stop', '{}')).status, 200);
      assert.equal((await rig.sandbox(vanished.workspace.id, '', undefined, 'DELETE')).status, 200);

      const doomed = [running, paused, vanished];

      for (const session of doomed) await expire(rig, session.id);
      await archive(rig, recent.id);
      await rig.services().sweep();

      for (const session of doomed) {
        for (const [method, path, body] of sessionRoutes(session.id)) {
          const response = await fetch(new URL(path, rig.base()), {
            method,
            headers,
            body: body && JSON.stringify(body),
          });

          assert.equal(response.status, 404, `${method} ${path}`);
          assert.equal(await errorCode(response), 'session_not_found');
        }

        assert.equal((await upload(rig, session.id, crypto.randomUUID())).status, 404);
        assert.deepEqual(await files(rig, 'attachments', session.id), []);
        assert.deepEqual(await files(rig, 'sessions', session.id), []);
        assert.equal(await rig.boxState(session.workspace.id), 'deleted');
      }

      const replayed = await rig.createResponse(operationId);
      assert.equal(replayed.status, 404, 'a replayed create never brings it back');
      assert.equal(await errorCode(replayed), 'session_not_found');

      const listed = async (query: string) =>
        ListSessionsResponse.parse(await (await rig.api('/v1/sessions' + query)).json()).sessions.map(({ id }) => id);

      assert.deepEqual(await listed(''), [kept.id]);
      assert.deepEqual(await listed('?archived=true'), [recent.id], 'one archived a moment ago is kept');
      assert.deepEqual(await found(), [], 'a deleted session is never found by search');
      assert.equal((await rig.session(kept.id)).workspace.state, 'running', 'a session never archived is untouched');
    } finally {
      await rig.close();
    }
  },
);

test(
  'deleting a session mid-run stops the run: the model is asked nothing more, and its command ends',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Wait a while', undefined, rig.bash('sleep 120')));
      await waitFor(() => rig.requests('POST', /\/commands$/).length || undefined);
      await expire(rig, session.id);
      assert.equal((await rig.session(session.id)).run.kind, 'running', 'archiving alone leaves the run going');

      const asked = rig.bodies.length;
      await rig.services().sweep();
      assert.equal(await rig.boxState(session.workspace.id), 'deleted', 'the command ended with its sandbox');
      // A quiet period: an aborted run must not ask the model again, as a run whose command was lost would.
      await setTimeout(1200);
      assert.equal(rig.bodies.length, asked);
      assert.deepEqual(await files(rig, 'sessions', session.id), []);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a failed sandbox delete is tried again by the next sweep, and files no session owns go at the next start',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const kept = await rig.create();
      await expire(rig, session.id);
      rig.setIntercept(({ method }) => (method === 'DELETE' ? new Response('down', { status: 503 }) : undefined));
      await rig.services().sweep();

      // The session is gone at once, while its sandbox waits.
      assert.equal((await rig.api(`/v1/sessions/${session.id}`)).status, 404);
      assert.equal(await rig.boxState(session.workspace.id), 'running');

      // As a crash between a session's row and its files leaves them.
      const orphan = crypto.randomUUID();

      await rig.restart(async () => {
        await writeFile(join(rig.dataDir, 'sessions', `${orphan}.db-wal`), 'left over');
        await mkdir(join(rig.dataDir, 'attachments', orphan));
        await writeFile(join(rig.dataDir, 'attachments', orphan, 'image.model'), 'left over');
      });

      assert.deepEqual(await files(rig, 'sessions', orphan), []);
      assert.deepEqual(await files(rig, 'attachments', orphan), []);
      assert.ok((await files(rig, 'sessions', kept.id)).length > 0);

      rig.setIntercept(() => undefined);
      await rig.services().sweep();
      assert.equal(await rig.boxState(session.workspace.id), 'deleted');
      assert.equal((await rig.session(kept.id)).workspace.state, 'running');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a message racing the deletion is either refused with 404 or keeps the session, never admitted and then deleted',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '10' });

    try {
      // Each session's message is sent its own moment after the sweep starts or before it, the timing under test.
      const leads = [200, 20, 5, 0, -5, -20, -200];
      const attempts = [];

      for (const lead of leads) attempts.push({ lead, session: await rig.create() });

      for (const [index, { lead, session }] of attempts.entries()) {
        await expire(rig, session.id);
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
          assert.equal(await errorCode(response), 'session_not_found');
          assert.equal(await rig.boxState(session.workspace.id), 'deleted');
        }

        if (index === 0) assert.equal(response.status, 202, 'a message well before the sweep keeps the session');

        if (index === leads.length - 1) assert.equal(response.status, 404, 'a message well after it is refused');
      }
    } finally {
      await rig.close();
    }
  },
);
