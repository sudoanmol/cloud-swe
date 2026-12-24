import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { FileContent } from '@cloud-swe/protocol/files';
import { Sandbox } from 'e2b';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { type Json, printed, refusal } from '../support/rig.ts';

const SECRET = 'text-only-the-fault-had';

test('requests the server can not serve are refused with a status and a code that say why', async (t) => {
  await using rig = await lifecycleRig({ GEMINI_API_KEY: 'fake-gemini-key' });

  const session = await rig.create();
  const path = `/v1/sessions/${session.id}`;

  await t.test('an unknown path is 404 not_found', async () => {
    assert.deepEqual(await refusal(await rig.api('/v1/nope')), { status: 404, code: 'not_found' });
  });

  await t.test(
    "an unexpected fault is 500 internal_error, and its text reaches no one but its class's name",
    async (t) => {
      const get = t.mock.method(rig.services().sessions, 'get', () => {
        throw new RangeError(SECRET);
      });

      let body = '';

      const log = await printed(async () => {
        const response = await rig.api(path);
        assert.equal(response.status, 500);
        body = await response.text();
      }, /Unhandled request error/);

      get.mock.restore();
      assert.equal(ApiError.parse(JSON.parse(body)).error.code, 'internal_error');
      assert.match(log, /RangeError/);

      for (const text of [body, log]) assert.equal(text.includes(SECRET), false);
    },
  );

  await t.test('an unknown environment, or an effort the model does not take, starts no session', async () => {
    const create = (body: { [key: string]: Json }) =>
      rig.api('/v1/sessions', { operationId: crypto.randomUUID(), ...body });

    const unfit = { provider: 'google', id: 'gemini-4-carbon', effort: 'max' };
    assert.deepEqual(await refusal(await create({ environment: 'nope' })), {
      status: 400,
      code: 'unknown_environment',
    });
    assert.deepEqual(await refusal(await create({ model: unfit })), { status: 400, code: 'invalid_request' });
    assert.deepEqual(await refusal(await rig.api(path, { model: unfit }, 'PATCH')), {
      status: 400,
      code: 'invalid_request',
    });
    await rig.update(session.id, { model: { ...unfit, effort: 'high' } });
    await rig.update(session.id, { model: session.model });
    const { sessions } = await rig.list();
    assert.deepEqual(
      sessions.map(({ id }) => id),
      [session.id],
    );
  });

  await t.test(
    'a read the sandbox fails is 503 sandbox_unreachable, and only the class of the fault is logged',
    async () => {
      rig.setIntercept(({ path }) => (path.endsWith('/exec') ? new Response(SECRET, { status: 500 }) : undefined));

      const log = await printed(async () => {
        assert.deepEqual(await refusal(await rig.api(`${path}/files`)), { status: 503, code: 'sandbox_unreachable' });
      }, /Sandbox read failed/);

      assert.equal(log.includes(SECRET), false);
      rig.setIntercept(() => undefined);
      assert.equal((await rig.api(`${path}/files`)).status, 200);
    },
  );

  await t.test('a deleted sandbox that cannot be replaced is 503 sandbox_not_ready', async () => {
    await rig.sandbox(session.workspace.id, '', undefined, 'DELETE');
    rig.setIntercept(({ method }) => (method === 'PUT' ? new Response('no', { status: 400 }) : undefined));
    assert.deepEqual(await refusal(await rig.send(session.id, 'Hello')), { status: 503, code: 'sandbox_not_ready' });
    rig.setIntercept(() => undefined);
    await rig.run(session.id, 'Hello');
  });

  await t.test(
    'a model of a provider without a key is 503 and names it, and the chat goes on with the old one',
    async () => {
      await rig.update(session.id, { model: { provider: 'openai', id: 'gpt-6.2-sol', effort: 'high' } });
      const refused = await rig.send(session.id, 'Hello');
      assert.match(await refused.clone().text(), /OpenAI/);
      assert.deepEqual(await refusal(refused), { status: 503, code: 'model_unavailable' });
      await rig.update(session.id, { model: session.model });
      await rig.run(session.id, 'Hello');
    },
  );

  await t.test('a chat whose model has left the catalog is 400 unknown_model', async () => {
    rig
      .services()
      .db.sql.query("UPDATE conversations SET model_id = 'claude-that-was' WHERE session_id = ?")
      .run(session.id);
    assert.deepEqual(await refusal(await rig.send(session.id, 'Hello')), { status: 400, code: 'unknown_model' });
  });
});

test('a key in the environment of the process is never used in place of a missing one', async () => {
  await using rig = await lifecycleRig({ ANTHROPIC_API_KEY: '' });
  process.env.ANTHROPIC_API_KEY = 'key-of-the-machine';

  try {
    const session = await rig.create();
    assert.deepEqual(await refusal(await rig.send(session.id, 'Hello')), { status: 503, code: 'model_unavailable' });
    assert.deepEqual(rig.bodies, []);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('a chat for which E2B may hold more than one sandbox gets no other one', async (t) => {
  await using rig = await lifecycleRig({ WORKSPACE_BACKEND: 'e2b', E2B_API_KEY: 'e2b_test_transport_only' });
  const nextItems = async () => [{ sandboxId: 'one' }, { sandboxId: 'two' }];
  t.mock.method(Sandbox, 'list', () => ({ hasNext: false, nextItems }));

  const create = t.mock.method(Sandbox, 'create', () => assert.fail('another sandbox was made'));

  const log = await printed(async () => assert.equal((await rig.create()).workspace.state, 'unreachable'));
  assert.match(log, /sandbox_creation_unconfirmed/);
  assert.equal(create.mock.callCount(), 0);
});

test('a read works while the sandbox takes none of the keys it is due', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();
  const secret = '/v1/environments/dev/network-secrets/KEY';

  assert.equal((await rig.api('/v1/environments/dev', {}, 'PUT')).status, 200);
  assert.equal((await rig.api(secret, { value: 'first' }, 'PUT')).status, 200);
  const session = await rig.create('dev');
  await rig.run(session.id, 'Write it', rig.bash('printf kept > note.txt'));

  const updates = () => rig.requests('POST', /\/headers$/).length;
  const before = updates();
  assert.equal((await rig.api(secret, { value: 'second' }, 'PUT')).status, 200);
  rig.setIntercept(({ path }) => (path.endsWith('/headers') ? new Response('no', { status: 503 }) : undefined));
  const response = await rig.api(`/v1/sessions/${session.id}/files/content?path=note.txt`);
  const file = FileContent.parse(await response.json());
  assert.equal(file.kind === 'text' && file.text, 'kept');
  assert.ok(updates() > before, 'the read tried to bring the keys up to date');
});
