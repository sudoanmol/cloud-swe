import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, CreateSessionRequest, CreateSessionResponse, type Session } from '@cloud-swe/protocol';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { headers, model, refusal, sandboxSettled, waitFor } from '../support/rig.ts';

test('sessions are created once each, and survive a restart', async (t) => {
  await using rig = await lifecycleRig({ MODEL_ID: model.id });
  const intent = CreateSessionRequest.parse({ operationId: crypto.randomUUID(), template: 'base', model });
  const post = (body: string) => fetch(new URL('/v1/sessions', rig.base()), { method: 'POST', headers, body });
  const create = (body: CreateSessionRequest) => post(JSON.stringify(body));
  const list = async () => (await rig.list()).sessions;
  /** How many times a sandbox was asked for under this workspace's ID. */
  const provisions = (workspaceId: string) => rig.requests('PUT', new RegExp(`^/workspaces/${workspaceId}$`)).length;
  let session: Session | undefined;

  await t.test('authentication precedes parsing and applies to unknown routes', async () => {
    for (const path of ['/v1/sessions', '/not-a-route']) {
      const response = await fetch(new URL(path, rig.base()));
      assert.deepEqual(await refusal(response), { status: 401, code: 'unauthorized' });
    }

    const wrong = await fetch(new URL('/v1/sessions', rig.base()), { headers: { Authorization: 'Bearer wrong' } });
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
    assert.equal((await post('x'.repeat(128 * 1024 + 1))).status, 413);
    assert.deepEqual(await list(), []);
  });

  await t.test('creation starts the sandbox and opens a native Pi conversation', async () => {
    const response = await create(intent);
    assert.equal(response.status, 201, await response.clone().text());
    const body = CreateSessionResponse.parse(await response.json());
    assert.equal(body.operationId, intent.operationId);
    const created = body.session;
    assert.deepEqual(created.model, { ...model, effort: 'high' });
    assert.equal(created.title, null);
    assert.equal(created.workspace.state, 'starting', 'the answer does not wait for the sandbox');
    session = await waitFor(() => rig.session(created.id), sandboxSettled);
    assert.deepEqual(session, { ...created, workspace: { ...created.workspace, state: 'running' } });
    assert.equal(await rig.boxState(session.workspace.id), 'running');
    assert.equal(provisions(session.workspace.id), 1);
  });

  await t.test('lost receipt and concurrent retries return one session; changed intent conflicts', async () => {
    assert.ok(session);

    for (const response of await Promise.all([create(intent), create(intent), create(intent)])) {
      assert.equal(response.status, 200);
      assert.equal(CreateSessionResponse.parse(await response.json()).session.id, session.id);
    }

    const conflict = await create({ ...intent, model: { provider: 'anthropic', id: 'claude-opus-5-6' } });
    assert.deepEqual(await refusal(conflict), { status: 409, code: 'operation_conflict' });
    const simultaneous = CreateSessionRequest.parse({ ...intent, operationId: crypto.randomUUID() });
    const concurrent = await Promise.all([create(simultaneous), create(simultaneous)]);
    assert.deepEqual(concurrent.map(({ status }) => status).toSorted(), [200, 201]);

    const [first, second] = await Promise.all(
      concurrent.map(async (response) => CreateSessionResponse.parse(await response.json()).session),
    );

    assert.ok(first && second);
    assert.equal(first.id, second.id);
    assert.notEqual(first.id, session.id);
    assert.notEqual(first.workspace.id, session.workspace.id, 'each session gets its own sandbox');
    assert.equal(second.workspace.id, first.workspace.id);
    await waitFor(() => rig.session(first.id), sandboxSettled);
    assert.equal(provisions(session.workspace.id), 1, 'retries never provision a second sandbox');
    assert.equal(provisions(first.workspace.id), 1);

    // Omitting template and model applies defaults, and naming them on a retry is a different body (conflict).
    const bare = { operationId: crypto.randomUUID() };
    const bareCreated = await post(JSON.stringify(bare));
    assert.equal(bareCreated.status, 201, await bareCreated.clone().text());
    const bareSession = CreateSessionResponse.parse(await bareCreated.json()).session;
    assert.deepEqual(bareSession.model, { ...model, effort: 'high' });
    assert.equal((await post(JSON.stringify(bare))).status, 200);
    assert.equal((await post(JSON.stringify({ ...bare, model }))).status, 409);
  });

  await t.test('session, native configuration, and deduplication survive a restart', async () => {
    assert.ok(session);
    await rig.restart();
    assert.deepEqual(await rig.session(session.id), session);
    const retry = await create(intent);
    assert.equal(retry.status, 200);
    assert.equal(CreateSessionResponse.parse(await retry.json()).session.id, session.id);
    assert.equal((await list()).length, 3);
    assert.equal(provisions(session.workspace.id), 1);
  });
});

test('a provider with no key fails closed, and one no longer used holds no slot', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1' });
  const noProvider = { WORKSPACE_BACKEND: 'e2b' };

  const refused = async () => refusal(await rig.createResponse());
  const notConfigured = { status: 503, code: 'sandbox_not_configured' };

  await rig.restart(undefined, noProvider);
  assert.deepEqual(await refused(), notConfigured);
  assert.deepEqual((await rig.list()).sessions, []);

  await rig.restart(undefined, { WORKSPACE_BACKEND: 'docker' });
  await rig.create();

  // The stored entry still says running and fills the cap, and asking the new provider about it can only fail.
  await rig.restart(undefined, noProvider);
  assert.deepEqual(await refused(), notConfigured);
});
