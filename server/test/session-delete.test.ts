/**
 * Path: server/test/session-delete.test.ts
 * Used by: pnpm test.
 * Purpose: An archived session is deleted by the Catalog's alarm once its retention passes: every route answers 404, its Thread holds nothing, its R2 files and sandbox (running, paused or already gone) are deleted, a run in progress stops, a replayed create can't bring it back, and failed steps and a restart mid-delete still finish.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ApiError, CreateSessionResponse, ListSessionsResponse, Session } from '@cloud-swe/protocol';
import { StoredSessionDeletion } from '@cloud-swe/protocol/storage';

import { lifecycleRig } from './lifecycle-rig.ts';
import { headers, threadDatabases, waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

// Three seconds of retention, and a second between retries and between the two teardowns.
const RETENTION_MS = 0.0000347 * 86_400_000;

const FAST = { ARCHIVE_RETENTION_DAYS: '0.0000347', SESSION_DELETE_RETRY_SECONDS: '1', MAX_SANDBOXES: '10' };

/** A rig whose sandbox deletes fail while `deletes.fail`. */
async function deletionRig() {
  const rig = await lifecycleRig(FAST);
  const deletes = { fail: false };

  rig.setIntercept(({ method, path }) =>
    deletes.fail && method === 'DELETE' && /^\/workspaces\/[^/]+$/.test(path)
      ? new Response('down', { status: 503 })
      : undefined,
  );

  return { rig, deletes };
}

function png() {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(10, 16);
  header.writeUInt32BE(10, 20);

  return Buffer.concat([header, randomBytes(100)]);
}

const upload = (rig: Rig, sessionId: string, attachmentId: string, original = false) =>
  fetch(new URL(`/v1/sessions/${sessionId}/attachments/${attachmentId}${original ? '/original' : ''}`, rig.base()), {
    method: 'PUT',
    headers: { Authorization: headers.Authorization, 'Content-Type': 'image/png' },
    body: png(),
  });

const keysUnder = async (rig: Rig, sessionId: string) =>
  (await (await rig.attachments()).list({ prefix: `${sessionId}/` })).objects.map(({ key }) => key);

async function archive(rig: Rig, id: string) {
  const response = await rig.api(`/v1/sessions/${id}/archive`, {}, 'POST');
  assert.equal(response.status, 200, await response.clone().text());

  return Session.parse(await response.json());
}

const errorCode = async (response: Response) => ApiError.parse(await response.json()).error.code;

const deletion = async (rig: Rig, id: string) => {
  const stored = await (await fetch(new URL(`/test/deletions/${id}`, rig.base()))).json();

  return stored === null ? undefined : StoredSessionDeletion.parse(stored);
};

const completed = (rig: Rig, id: string) =>
  waitFor(
    () => deletion(rig, id),
    (row) => Boolean(row?.completedAt),
    30_000,
  );

const gone = (rig: Rig, id: string) =>
  waitFor(
    async () => (await rig.api(`/v1/sessions/${id}`)).status,
    (status) => status === 404,
    30_000,
  );

/** Every route of a session, with a body each would accept. */
function sessionRoutes(id: string): Array<[method: string, path: string, body?: object]> {
  const conversation = `/v1/sessions/${id}/conversations/1`;
  const operationId = crypto.randomUUID();

  return [
    ['GET', `/v1/sessions/${id}`],
    ['PATCH', `/v1/sessions/${id}`, { title: 'Back' }],
    ['POST', `/v1/sessions/${id}/archive`],
    ['POST', `/v1/sessions/${id}/unarchive`],
    ['POST', `${conversation}/messages`, { operationId, text: 'Hello' }],
    ['POST', `${conversation}/cancel`, { operationId, runId: operationId }],
    ['POST', `${conversation}/compact`, {}],
    ['POST', `${conversation}/rewind`, { operationId, before: '1' }],
    ['GET', `${conversation}/snapshot`],
    ['GET', `${conversation}/events`],
    ['GET', `${conversation}/history`],
    ['GET', `/v1/sessions/${id}/operations/${operationId}`],
    ['POST', `/v1/sessions/${id}/questions/${operationId}`, { decline: true }],
    ['POST', `/v1/sessions/${id}/secret-requests/${operationId}`, { decline: true }],
    ['GET', `/v1/sessions/${id}/background-commands/${operationId}/output`],
    ['POST', `/v1/sessions/${id}/background-commands/${operationId}/stop`],
    ['GET', `/v1/sessions/${id}/attachments/${operationId}`],
  ];
}

/** The tables of every Thread database. */
async function threadTables(rig: Rig) {
  const databases = (await threadDatabases(rig.storage)).filter((path) => !path.endsWith('metadata.sqlite'));

  return databases.map((path) => {
    const database = new DatabaseSync(path, { readOnly: true });

    try {
      return database
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map(({ name }) => String(name));
    } finally {
      database.close();
    }
  });
}

test(
  'past its retention an archived session is gone: every route 404s, and its Thread, files and sandbox are deleted',
  { timeout: 120_000 },
  async () => {
    const { rig } = await deletionRig();

    try {
      const operationId = crypto.randomUUID();
      const created = await rig.createResponse(operationId);
      assert.equal(created.status, 201);
      const { session: running } = CreateSessionResponse.parse(await created.json());
      const paused = await rig.create();
      const vanished = await rig.create();
      const kept = await rig.create();

      const attachmentId = crypto.randomUUID();
      assert.equal((await upload(rig, running.id, attachmentId)).status, 201);
      assert.equal((await upload(rig, running.id, attachmentId, true)).status, 201);
      assert.equal((await keysUnder(rig, running.id)).length, 2);

      // One sandbox runs, one is paused, and one is already gone at the provider.
      assert.equal((await rig.sandbox(paused.workspace.id, '/stop', '{}')).status, 200);
      await fetch(new URL(`/workspaces/${vanished.workspace.id}`, process.env.DOCKER_SANDBOX_URL), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN },
      });

      const doomed = [running, paused, vanished];

      for (const session of doomed) await archive(rig, session.id);

      for (const session of doomed) {
        await gone(rig, session.id);
        const row = await completed(rig, session.id);
        assert.ok(row?.tornDownAt && row.completedAt);
        assert.ok(Date.parse(row.completedAt) - Date.parse(row.tornDownAt) >= 1000, 'the second teardown waited');
      }

      for (const session of doomed) {
        for (const [method, path, body] of sessionRoutes(session.id)) {
          const response = await fetch(new URL(path, rig.base()), {
            method,
            headers,
            body: body && JSON.stringify(body),
          });

          assert.equal(response.status, 404, `${method} ${path}`);
          assert.equal(ApiError.parse(await response.json()).error.code, 'session_not_found');
        }

        assert.equal((await upload(rig, session.id, crypto.randomUUID())).status, 404);
        assert.deepEqual(await keysUnder(rig, session.id), [], 'nothing is left under its R2 prefix');
        assert.equal(await rig.boxState(session.workspace.id), 'deleted');
      }

      assert.deepEqual(await keysUnder(rig, running.id), [], 'a refused upload writes nothing to R2');
      const replayed = await rig.createResponse(operationId);
      assert.equal(replayed.status, 404, 'a replayed create never brings it back');
      assert.equal(ApiError.parse(await replayed.json()).error.code, 'session_not_found');

      const listed = async (query: string) =>
        ListSessionsResponse.parse(await (await rig.api('/v1/sessions' + query)).json()).sessions.map(({ id }) => id);

      assert.deepEqual(await listed(''), [kept.id]);
      assert.deepEqual(await listed('?archived=true'), []);
      assert.equal((await rig.session(kept.id)).workspace.state, 'running', 'a session never archived is untouched');

      // Every Thread but the kept one's is empty, its alarm included; at most Miniflare's own name table is left.
      const tables = await threadTables(rig);
      const emptied = tables.filter((names) => names.every((name) => name === '__miniflare_do_name'));
      assert.equal(emptied.length, 3, JSON.stringify(tables));
    } finally {
      await rig.close();
    }
  },
);

test(
  'deleting a session mid-run stops the run: the model is asked nothing more, and its command ends',
  { timeout: 120_000 },
  async () => {
    const { rig } = await deletionRig();

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Wait a while', undefined, rig.bash('sleep 120')));
      await waitFor(() => rig.requests('POST', /\/commands$/).length || undefined);
      await archive(rig, session.id);
      assert.equal((await rig.session(session.id)).run.kind, 'running', 'archiving alone leaves the run going');

      await gone(rig, session.id);
      const asked = rig.bodies.length;
      await completed(rig, session.id);
      assert.equal(await rig.boxState(session.workspace.id), 'deleted', 'the command ended with its sandbox');
      // A quiet period: an aborted run must not ask the model again, as a run whose command was lost would.
      await setTimeout(3000);
      assert.equal(rig.bodies.length, asked);
    } finally {
      await rig.close();
    }
  },
);

test(
  'failed R2 and sandbox deletes are retried, and a restart mid-delete still finishes it',
  { timeout: 120_000 },
  async () => {
    const { rig, deletes } = await deletionRig();

    try {
      const session = await rig.create();
      assert.equal((await upload(rig, session.id, crypto.randomUUID())).status, 201);
      await rig.r2Deletes('fail');
      deletes.fail = true;
      await archive(rig, session.id);

      // The teardown comes first and needs neither: the session is gone while its files and sandbox wait.
      await gone(rig, session.id);
      const attempts = () => rig.requests('DELETE', new RegExp(`^/workspaces/${session.workspace.id}$`)).length;
      await waitFor(attempts, (count) => count >= 2);
      assert.equal((await keysUnder(rig, session.id)).length, 1);
      assert.equal(await rig.boxState(session.workspace.id), 'running');
      assert.equal((await deletion(rig, session.id))?.completedAt, null);

      await rig.r2Deletes('ok');
      await waitFor(
        () => keysUnder(rig, session.id),
        (keys) => keys.length === 0,
      );
      assert.equal((await deletion(rig, session.id))?.completedAt, null, 'not complete while its sandbox remains');

      await rig.restart();
      const before = attempts();
      await waitFor(attempts, (count) => count > before);
      deletes.fail = false;
      await completed(rig, session.id);
      assert.equal(await rig.boxState(session.workspace.id), 'deleted');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a message racing the deletion is either refused with 404 or keeps the session, never admitted and then deleted',
  { timeout: 120_000 },
  async () => {
    const { rig } = await deletionRig();

    try {
      // One session per moment, from well before its deadline to well after, each archived at the same time. The two
      // ends are seconds away, so a loaded runner can't move them to the other side of the deletion.
      const offsets = [-3000, -150, -50, 0, 25, 50, 100, 200, 400, 6000];
      const sessions = [];

      for (const _ of offsets) sessions.push(await rig.create());
      const archived = await Promise.all(sessions.map((session) => archive(rig, session.id)));
      const deadline = Math.max(...archived.map(({ archivedAt }) => Date.parse(archivedAt ?? ''))) + RETENTION_MS;

      const outcomes = await Promise.all(
        sessions.map(async (session, index) => {
          // Each message is sent at its own moment around the deadline: the timing is what this test is about.
          await setTimeout(Math.max(0, deadline + (offsets[index] ?? 0) - Date.now()));
          const response = await rig.send(session.id, 'Still here');

          return { session, status: response.status, code: response.ok ? undefined : await errorCode(response) };
        }),
      );

      // Past every deadline and a retry: a deletion that wrongly went ahead would have started by now.
      await setTimeout(2500);

      for (const { session, status, code } of outcomes) {
        if (status === 202) {
          // Admitted: the session survives, unarchived, with no deletion started.
          assert.equal((await rig.session(session.id)).archivedAt, null);
          assert.equal(await deletion(rig, session.id), undefined);
          assert.equal(await rig.boxState(session.workspace.id), 'running');
        } else {
          assert.deepEqual({ status, code }, { status: 404, code: 'session_not_found' });
          await completed(rig, session.id);
        }
      }

      assert.equal(outcomes[0]?.status, 202, 'a message well before the deadline keeps the session');
      assert.equal(outcomes.at(-1)?.status, 404, 'a message well after it is refused');
    } finally {
      await rig.close();
    }
  },
);
