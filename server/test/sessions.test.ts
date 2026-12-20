/**
 * Path: server/test/sessions.test.ts
 * Used by: bun run test.
 * Purpose: Real HTTP through the Worker, Catalog, Thread and Pi: creation, retries, listing and fail-closed configuration.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import {
  ApiError,
  CreateSessionRequest,
  CreateSessionResponse,
  ListSessionsResponse,
  Session,
} from '@cloud-swe/protocol';
import { Sandbox } from 'e2b';

import { headers, sandboxLedger } from './rig.ts';
import { runtime, configuredModel, token } from './runtime.ts';

const template = 'base';
const model = configuredModel;
const backend = process.env.WORKSPACE_BACKEND ?? 'docker';

if (backend !== 'docker' && backend !== 'e2b') throw new Error('Invalid WORKSPACE_BACKEND');

if (backend === 'e2b' && !process.env.E2B_API_KEY) throw new Error('E2B mode requires E2B_API_KEY');

// The runtime's default template, `other`, exists only on the Docker double: E2B refuses a session that omits its
// template unless the default is a real one.
const bindings = { WORKSPACE_BACKEND: backend, ...(backend === 'e2b' && { WORKSPACE_TEMPLATES: template }) };

/** The backend's own sandboxes for an app workspace, found the way the server finds lost ones. */
async function sandboxesFor(workspaceId: string): Promise<string[]> {
  if (backend === 'docker') {
    const response = await fetch(new URL(`/workspaces/${workspaceId}`, process.env.DOCKER_SANDBOX_URL), {
      headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}` },
    });

    return response.ok ? [workspaceId] : [];
  }

  // E2B's list shows a new sandbox within about half a second (measured), so an empty answer isn't final yet.
  for (let attempt = 0; attempt < 20; attempt++) {
    const found = await Sandbox.list({
      apiKey: process.env.E2B_API_KEY,
      query: { metadata: { cloudSweWorkspace: workspaceId } },
    }).nextItems();

    if (found.length > 0) return found.map((sandbox) => sandbox.sandboxId);
    // E2B's list takes a moment to show a new sandbox.
    await setTimeout(250);
  }

  return [];
}

test(
  'real Hono HTTP → catalog DO → PiHarness → SQLite session, with workspace adapter',
  { timeout: 90_000 },
  async (t) => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-'));
    let mf = runtime(storage, { bindings });
    let base: URL;

    async function request(path: string, options: RequestInit = {}) {
      return fetch(new URL(path, base), {
        ...options,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...options.headers },
      });
    }

    const intent = CreateSessionRequest.parse({
      operationId: crypto.randomUUID(),
      template,
      model,
    });

    const post = (body: string) => request('/v1/sessions', { method: 'POST', body });
    const create = (body: CreateSessionRequest) => post(JSON.stringify(body));
    let session: Session | undefined;
    const workspaceIds: string[] = [];

    try {
      base = await mf.ready;
      await t.test('authentication precedes parsing and applies to unknown routes', async () => {
        for (const path of ['/v1/sessions', '/not-a-route']) {
          const response = await fetch(new URL(path, base));
          assert.equal(response.status, 401);
          assert.equal(ApiError.parse(await response.json()).error.code, 'unauthorized');
        }

        const wrong = await request('/v1/sessions', { headers: { Authorization: 'Bearer wrong' } });
        assert.equal(wrong.status, 401);
      });

      await t.test('invalid requests do not create sessions', async () => {
        for (const value of [
          {},
          { ...intent, token: 'never-accepted' },
          { ...intent, model: { provider: 'other', id: 'other' } },
          { ...intent, template: 'not-allowlisted' },
          { ...intent, workspaceId: crypto.randomUUID() },
        ]) {
          const response = await post(JSON.stringify(value));
          assert.equal(response.status, 400);
          ApiError.parse(await response.json());
        }

        assert.equal((await post('{')).status, 400);
        const oversized = await post('x'.repeat(128 * 1024 + 1));
        assert.equal(oversized.status, 413);
        assert.deepEqual(ListSessionsResponse.parse(await (await request('/v1/sessions')).json()).sessions, []);
      });

      await t.test(`creation checks the actual ${backend} workspace and opens a native Pi conversation`, async () => {
        const response = await create(intent);
        assert.equal(response.status, 201, await response.clone().text());
        const body = CreateSessionResponse.parse(await response.json());
        assert.equal(body.operationId, intent.operationId);
        session = body.session;
        assert.deepEqual(session.model, { ...model, effort: 'high' });
        assert.equal(session.title, null);
        assert.equal(session.workspace.state, 'running');
        workspaceIds.push(session.workspace.id);
        const sandboxes = await sandboxesFor(session.workspace.id);
        assert.equal(sandboxes.length, 1, 'exactly one sandbox was provisioned');

        if (backend !== 'docker') {
          assert.ok(!JSON.stringify(session).includes(String(sandboxes[0])), 'Sandbox IDs stay server-side');
        }

        assert.deepEqual(Session.parse(await (await request(`/v1/sessions/${session.id}`)).json()), session);
      });

      await t.test('lost receipt and concurrent retries return one session; changed intent conflicts', async () => {
        assert.ok(session);
        const responses = await Promise.all([create(intent), create(intent), create(intent)]);

        for (const response of responses) {
          assert.equal(response.status, 200);
          assert.equal(CreateSessionResponse.parse(await response.json()).session.id, session.id);
        }

        const conflict = await create({ ...intent, model: { ...model, id: 'claude-opus-5-5' } });
        assert.equal(conflict.status, 409);
        assert.equal(ApiError.parse(await conflict.json()).error.code, 'operation_conflict');
        const simultaneous = CreateSessionRequest.parse({ ...intent, operationId: crypto.randomUUID() });
        const concurrent = await Promise.all([create(simultaneous), create(simultaneous)]);
        assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 201]);
        const bodies = await Promise.all(concurrent.map(async (r) => CreateSessionResponse.parse(await r.json())));
        assert.equal(bodies[0]?.session.id, bodies[1]?.session.id);
        assert.notEqual(bodies[0]?.session.id, session.id);
        const second = bodies[0]?.session.workspace.id;
        assert.ok(second);
        workspaceIds.push(second);
        assert.notEqual(second, session.workspace.id, 'each session gets its own sandbox');
        assert.equal(bodies[1]?.session.workspace.id, second);
        assert.equal((await sandboxesFor(session.workspace.id)).length, 1, 'retries never provision a second sandbox');
        assert.equal((await sandboxesFor(second)).length, 1);

        // Omitting template and model applies defaults, and naming them on a retry is a different body (conflict).
        const bare = { operationId: crypto.randomUUID() };
        const bareCreated = await post(JSON.stringify(bare));
        assert.equal(bareCreated.status, 201, await bareCreated.clone().text());
        const bareSession = CreateSessionResponse.parse(await bareCreated.json()).session;
        workspaceIds.push(bareSession.workspace.id);
        assert.deepEqual(bareSession.model, { ...model, effort: 'high' });
        assert.equal((await post(JSON.stringify(bare))).status, 200);
        assert.equal((await post(JSON.stringify({ ...bare, model }))).status, 409);
      });

      await t.test('session, native configuration, and deduplication survive a workerd restart', async () => {
        assert.ok(session);
        await mf.dispose();
        mf = runtime(storage, { bindings });
        base = await mf.ready;
        assert.deepEqual(Session.parse(await (await request(`/v1/sessions/${session.id}`)).json()), session);
        const retry = await create(intent);
        assert.equal(retry.status, 200);
        assert.equal(CreateSessionResponse.parse(await retry.json()).session.id, session.id);
        assert.equal(ListSessionsResponse.parse(await (await request('/v1/sessions')).json()).sessions.length, 3);

        assert.equal((await sandboxesFor(session.workspace.id)).length, 1);
      });
    } finally {
      if (backend === 'e2b') {
        for (const workspaceId of workspaceIds) {
          for (const sandboxId of await sandboxesFor(workspaceId)) {
            await Sandbox.kill(sandboxId, { apiKey: process.env.E2B_API_KEY });
          }
        }
      }

      await mf.dispose();

      if (backend !== 'e2b') {
        const sandboxes = sandboxLedger();

        for (const workspaceId of workspaceIds) sandboxes.add(workspaceId);
        await sandboxes.deleteAll();
      }

      await rm(storage, { recursive: true, force: true });
    }
  },
);

test(
  'unavailable workspace fails closed without a session; missing auth configuration fails closed',
  { timeout: 30_000 },
  async () => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-unavailable-'));
    const mf = runtime(storage, { bindings: { WORKSPACE_BACKEND: 'e2b', E2B_API_KEY: '' } });

    try {
      const base = await mf.ready;

      const response = await fetch(new URL('/v1/sessions', base), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: crypto.randomUUID(), template, model }),
      });

      assert.equal(response.status, 503);
      assert.equal(ApiError.parse(await response.json()).error.code, 'sandbox_not_configured');
      const list = await fetch(new URL('/v1/sessions', base), { headers: { Authorization: `Bearer ${token}` } });
      assert.deepEqual(ListSessionsResponse.parse(await list.json()).sessions, []);
    } finally {
      await mf.dispose();
    }

    const unconfigured = runtime(storage, { bindings: { BETTER_AUTH_SECRET: '' } });

    try {
      const response = await fetch(new URL('/v1/sessions', await unconfigured.ready));
      assert.equal(response.status, 503);
    } finally {
      await unconfigured.dispose();
      await rm(storage, { recursive: true, force: true });
    }
  },
);

test('a sandbox from a provider this Worker no longer runs holds no slot', { timeout: 60_000 }, async () => {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-provider-switch-'));
  const sandboxes = sandboxLedger();

  const create = async (base: URL) =>
    fetch(new URL('/v1/sessions', base), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        template: 'base',
        model: configuredModel,
      }),
    });

  try {
    const before = runtime(storage, { bindings: { MAX_SANDBOXES: '1' } });
    const created = await create(await before.ready);
    assert.equal(created.status, 201);
    sandboxes.add(CreateSessionResponse.parse(await created.json()).session.workspace.id);
    await before.dispose();

    // The stored entry still says running, and asking the new provider about it can only fail.
    const after = runtime(storage, { bindings: { MAX_SANDBOXES: '1', WORKSPACE_BACKEND: 'e2b', E2B_API_KEY: '' } });

    try {
      const refused = ApiError.parse(await (await create(await after.ready)).json());
      assert.equal(refused.error.code, 'sandbox_not_configured');
    } finally {
      await after.dispose();
    }
  } finally {
    await sandboxes.deleteAll();
    await rm(storage, { recursive: true, force: true });
  }
});
