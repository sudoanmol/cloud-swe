import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { SessionId, WorkspaceId } from '@cloud-swe/protocol';

import { inspectWorkspace } from '../../src/sandboxes/index.ts';
import { SessionCreation } from '../../src/sandboxes/store.ts';
import { vm } from '../../src/sandboxes/vm.ts';
import { provisionWorkspace, run } from '../support/sandbox-live.ts';

const id = 'fa879d6e-bd71-48df-a621-f070c8df45da';

const creation = SessionCreation.parse({
  request: { operationId: id },
  template: 'cloud-swe',
  model: { provider: 'anthropic', id: 'configured-model', effort: 'high' },
  sessionId: id,
  workspaceId: id,
  createdAt: new Date().toISOString(),
});

const installation = '0b6f2a8e-3c1d-4e5f-9a7b-8c6d5e4f3a2b';

/** Our own server, or what is in front of it, with an answer for each call. Returns the calls it got. */
function ownServer(t: TestContext, answer: (call: string) => Response) {
  const calls: string[] = [];

  t.mock.method(globalThis, 'fetch', async (url: URL, { method }: RequestInit) => {
    calls.push(`${method} ${url.pathname.replace('/v1/sandboxes/', '')}`);

    return answer(calls.at(-1) ?? '');
  });

  return calls;
}

const ownEnv = { SANDBOX_HOST_URL: 'https://sandbox-server.test:7070', SANDBOX_HOST_TOKEN: 'test' };
const refuses = (status: number, error: string) => Response.json({ error }, { status });

test('our own server has refused only when it says so itself, because a proxy in front of it knows nothing', async (t) => {
  let answer = refuses(503, 'no_memory');
  ownServer(t, () => answer);
  const make = async () => (await run(provisionWorkspace(ownEnv, 'vm', creation, installation))).sandboxId;

  await assert.rejects(make(), { reason: 'no_memory' });

  for (const [status, error] of [
    [409, 'busy'],
    [507, 'no_disk'],
  ] as const) {
    answer = refuses(status, error);
    await assert.rejects(make(), { reason: 'refused' });
  }

  for (const status of [408, 409, 429, 502, 503, 507]) {
    answer = new Response('from a proxy', { status });
    await assert.rejects(make(), { reason: 'unavailable' }, String(status));
  }

  answer = refuses(500, 'failed');
  await assert.rejects(make(), { reason: 'unavailable' });

  // A chat gives up a sandbox that is gone, with the files in it.
  const look = () => run(inspectWorkspace(ownEnv, { provider: 'vm', sandboxId: id }));

  for (const status of [404, 410]) {
    answer = refuses(status, 'deleted');
    assert.equal(await look(), 'deleted');
    answer = new Response('from a proxy', { status });
    await assert.rejects(look(), { reason: 'unavailable' }, String(status));
    await assert.rejects(make(), { reason: 'unavailable' }, String(status));
  }
});

test('a proxy that knows nothing is not believed right after an unlock either', async (t) => {
  let locked = true;
  const calls = ownServer(t, (call) => {
    if (call === 'POST /v1/unlock') {
      locked = false;

      return Response.json({});
    }

    return locked ? refuses(423, 'locked') : new Response('from a proxy', { status: 404 });
  });

  const env = { ...ownEnv, SANDBOX_HOST_DISK_KEY: 'key' };
  await assert.rejects(run(inspectWorkspace(env, { provider: 'vm', sandboxId: id })), { reason: 'unavailable' });
  assert.deepEqual(calls, [`GET ${id}`, 'POST /v1/unlock', `GET ${id}`]);
});

test('a copy that was refused can be asked for again, and the first failure is the one that is told', async (t) => {
  let answers: Record<string, () => Response> = {};
  const calls = ownServer(t, (call) => answers[call]?.() ?? refuses(500, 'failed'));
  const request = {
    from: 'fa879d6e-bd71-48df-a621-f070c8df45db',
    to: WorkspaceId.parse(id),
    installationId: installation,
    chat: SessionId.parse(id),
  };
  const copy = async () => vm.copy?.(ownEnv, request, AbortSignal.timeout(5000));
  const asked = `POST ${request.from}/copies`;

  answers = { [asked]: () => refuses(503, 'no_memory') };
  await assert.rejects(copy(), { reason: 'no_memory' });
  answers = { [asked]: () => refuses(410, 'deleted') };
  await assert.rejects(copy(), { reason: 'expired' });
  assert.deepEqual(calls, [asked, asked], 'a delete would use up the ID');

  // It may have been made, also when a later look at it is refused. Whoever asked for it deletes it.
  calls.length = 0;
  answers = { [asked]: () => new Response('from a proxy', { status: 504 }) };
  await assert.rejects(copy(), { reason: 'unavailable', status: 504 });
  answers = {
    [asked]: () => Response.json({ state: 'starting' }),
    [`GET ${id}`]: () => refuses(401, 'unauthorized'),
  };
  await assert.rejects(copy(), { reason: 'unavailable', status: 401 });
  assert.deepEqual(calls, [asked, asked, `GET ${id}`]);
});
