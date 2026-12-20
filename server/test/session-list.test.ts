/**
 * Path: server/test/session-list.test.ts
 * Used by: bun run test.
 * Purpose: The session list follows each session's own changes (activity order, title, preview, run state, open requests) with no client connected and without asking any session; session routes go straight to the session, which answers 404 for an unknown ID without storing anything; sign-in and the body limit still guard every session route.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { ApiError, ListSessionsResponse, type SessionSummary, sessionSummary } from '@cloud-swe/protocol';
import { type Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import { lifecycleRig } from './lifecycle-rig.ts';
import { generatedTitle, modelAnswer } from './model-answer.ts';
import { type Call, headers, model, threadDatabases, waitFor } from './rig.ts';
import { runtime } from './runtime.ts';

const Tally = z.object({ THREADS: z.number(), CREDENTIALS: z.number() });
const StubCalls = z.object({ worker: Tally, catalog: Tally });

test(
  'the list follows each session by its own writes, newest activity first, and never asks a session',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const held: Array<() => void> = [];

    const list = async (query = '') =>
      ListSessionsResponse.parse(await (await rig.api('/v1/sessions' + query)).json()).sessions;

    const row = async (id: string) => (await list()).find((summary) => summary.id === id);

    const until = async (id: string, done: (summary: SessionSummary) => boolean) =>
      waitFor(async () => {
        const summary = await row(id);

        return summary && done(summary) ? summary : undefined;
      });

    const stubCalls = async () => StubCalls.parse(await (await fetch(new URL('/test/stub-calls', rig.base()))).json());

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
      rig.setAnswer(
        (_, request) =>
          new Promise<WorkerResponse>((resolve) => {
            const finish = () => resolve(modelAnswer(model.id, [], { text: 'All  tests\npass now' }));
            held.push(finish);
            request.signal.addEventListener('abort', finish, { once: true });
          }),
      );

      const receipt = await rig.accepted(await rig.send(a.id, 'Fix the flaky test\nin the parser'));

      const running = await until(a.id, (summary) => summary.run.kind === 'running');
      assert.ok(['Fix the flaky test', generatedTitle('Fix the flaky test')].includes(running.title ?? ''));
      await until(a.id, (summary) => summary.title === generatedTitle('Fix the flaky test'));
      assert.equal(running.preview, 'Fix the flaky test in the parser');
      assert.equal(running.openRequests, 0);
      assert.equal((await list())[0]?.id, a.id, 'its message moved it to the top');

      // It finishes with no client connected: only the list is read.
      await waitFor(() => held.length > 0 || undefined);

      for (const finish of held) finish();
      const finished = await until(a.id, (summary) => summary.run.kind === 'completed');
      assert.deepEqual(finished.run, { kind: 'completed', runId: receipt.runId });
      assert.equal(finished.preview, 'All tests pass now');
      assert.ok(finished.updatedAt > running.createdAt);
      rig.setAnswer(undefined);

      // Open questions and secret requests both count toward openRequests and match sessionSummary().
      const ask: Call = { id: crypto.randomUUID(), name: 'ask_user_question', arguments: { questions: [question] } };

      const askSecret: Call = {
        id: crypto.randomUUID(),
        name: 'request_network_secret',
        arguments: { name: 'KEY', hosts: ['api.example.test'], reason: 'For the API' },
      };

      await rig.accepted(await rig.send(b.id, 'Pick a cache', undefined, ask));
      await until(b.id, (summary) => summary.openRequests === 1 && summary.run.kind === 'completed');
      await rig.accepted(await rig.send(b.id, 'Need key', undefined, askSecret));
      const bothOpen = await until(b.id, (summary) => summary.openRequests === 2 && summary.run.kind === 'completed');
      const fullB = await rig.session(b.id);
      assert.deepEqual(bothOpen, sessionSummary(fullB, bothOpen.preview));

      const [asked] = fullB.questions;
      assert.ok(asked);
      const answered = await rig.api(`/v1/sessions/${b.id}/questions/${asked.id}`, { decline: true });
      assert.equal(answered.status, 200, await answered.clone().text());
      await until(b.id, (summary) => summary.openRequests === 1);

      // A rename moves the title, not the order: activity is the newest message.
      const order = (await list()).map(({ id }) => id);
      const renamed = await rig.api(`/v1/sessions/${c.id}`, { title: 'Release notes' }, 'PATCH');
      assert.equal(renamed.status, 200, await renamed.clone().text());
      await until(c.id, (summary) => summary.title === 'Release notes');
      assert.deepEqual(
        (await list()).map(({ id }) => id),
        order,
      );

      // Paging walks every row once, in order, and listing asks no session and no credentials.
      const before = await stubCalls();
      assert.ok(before.catalog.THREADS > 0, 'the Catalog counts the Threads it asks, as at creation');
      const pages: string[] = [];
      let cursor: string | null = null;

      do {
        const query: string = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : '?limit=1';
        const page = ListSessionsResponse.parse(await (await rig.api('/v1/sessions' + query)).json());
        pages.push(...page.sessions.map(({ id }) => id));
        cursor = page.nextCursor;
      } while (cursor);

      assert.deepEqual(pages, order);
      const after = await stubCalls();
      assert.equal(after.worker.THREADS, before.worker.THREADS);
      assert.deepEqual(after.catalog, before.catalog);
    } finally {
      for (const finish of held) finish();
      await rig.close();
    }
  },
);

test(
  'a list row is the summary of the full session view, with a question and a secret request open',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      await rig.api('/v1/environments/dev', {}, 'PUT');
      const session = await rig.create('dev');

      // One request of each kind the row counts.
      const calls: Call[] = [
        { id: crypto.randomUUID(), name: 'ask_user_question', arguments: { questions: [question] } },
        {
          id: crypto.randomUUID(),
          name: 'request_network_secret',
          arguments: { name: 'KEY', hosts: ['api.example.test'], reason: 'For the API' },
        },
      ];

      for (const call of calls) {
        await rig.accepted(await rig.send(session.id, 'Ship it', undefined, call));
        await rig.settled(session.id);
      }

      const row = await waitFor(async () => {
        const { sessions } = ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json());
        const found = sessions.find(({ id }) => id === session.id);

        return found?.openRequests === 2 && found.run.kind === 'completed' ? found : undefined;
      });

      const full = await rig.session(session.id);
      assert.equal(full.questions.length, 1);
      assert.equal(full.secretRequests.length, 1);
      // Checked on their own, since the row and the comparison below are both built by `sessionSummary`.
      assert.equal(row.openRequests, 2);
      assert.deepEqual(row.run, full.run);
      assert.equal(row.title, full.title);
      // A freshness check: the stored row matches what the summary of the session's current view would be.
      assert.deepEqual(row, sessionSummary(full, row.preview));
    } finally {
      await rig.close();
    }
  },
);

const question = {
  question: 'Which cache?',
  header: 'Cache',
  options: [
    { label: 'Redis', description: 'About Redis' },
    { label: 'LRU', description: 'About LRU' },
  ],
};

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
  ['GET', `/v1/sessions/${id}/files?path=src`],
  ['GET', `/v1/sessions/${id}/files/search?query=main`],
  ['GET', `/v1/sessions/${id}/files/content?path=README.md`],
  ['GET', `/v1/sessions/${id}/changes`],
  ['GET', `/v1/sessions/${id}/changes/refs`],
];

test('session routes need sign-in, keep the body limit, and an unknown session stores nothing', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-routing-'));

  try {
    const mf = runtime(storage);

    try {
      const base = await mf.ready;

      for (const [method, path, body] of routes) {
        const init = { method, body: body && JSON.stringify(body) };
        const json = { 'Content-Type': 'application/json' };
        const anonymous = await fetch(new URL(path, base), { ...init, headers: json });

        assert.equal(anonymous.status, 401, `${method} ${path} without sign-in`);

        if (body) {
          const oversized = await fetch(new URL(path, base), { method, headers, body: 'x'.repeat(128 * 1024 + 1) });

          assert.equal(oversized.status, 413, `${method} ${path} with an oversized body`);
        }

        // Search and the list are the Catalog's; only the routes below reach a session's Thread.
        if (!path.startsWith(`/v1/sessions/${id}`)) continue;

        // For a session that doesn't exist, the 404 comes before a bad body or query, as it always has. Every query
        // schema is strict, so `limit=0` alone is a bad query for each route that reads one.
        const bad = body ? { method, body: '{"unexpected":true}' } : { method };
        const badPath = body ? path : `${path.split('?')[0] ?? path}?limit=0`;
        const refused = await fetch(new URL(badPath, base), { ...bad, headers });

        assert.equal(refused.status, 404, `${method} ${path} for an unknown session, with a bad request`);
        const unknown = await fetch(new URL(path, base), { ...init, headers });
        assert.equal(unknown.status, 404, `${method} ${path} for an unknown session`);
        assert.equal(ApiError.parse(await unknown.json()).error.code, 'session_not_found');
      }
    } finally {
      await mf.dispose();
    }

    // The Thread was reached for that ID and wrote nothing: no Pi tables, no key-value rows, only Miniflare's name.
    // `metadata.sqlite` is workerd's own, beside every object's database.
    const databases = (await threadDatabases(storage)).filter((path) => !path.endsWith('metadata.sqlite'));
    assert.equal(databases.length, 1);
    const database = new DatabaseSync(databases[0] ?? '', { readOnly: true });

    try {
      const tables = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
      assert.deepEqual(
        tables.map(({ name }) => name),
        ['__miniflare_do_name'],
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});
