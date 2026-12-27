import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse, Session } from '@cloud-swe/protocol';
import { Sandbox } from 'e2b';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { call, callApi, model, sandboxSettled, waitFor } from '../support/rig.ts';
import { sandboxFile } from '../support/sandbox-reader.ts';
import { answerFetch, realFetch, signIn, start } from '../support/server.ts';

const SANDBOX = /^\/workspaces\/[^/]+$/;

/** Holds every sandbox create until `release()`: the provider has not made it yet. */
function holdCreates(rig: Rig) {
  const gate = Promise.withResolvers<void>();

  rig.setIntercept(async ({ method, path }, forward) => {
    if (method !== 'PUT' || !SANDBOX.test(path)) return undefined;
    await gate.promise;

    return forward();
  });

  return gate.resolve;
}

test("a new chat's first words arrive before its sandbox does, and its tools wait for the sandbox and work", async () => {
  await using rig = await lifecycleRig();
  const release = holdCreates(rig);

  try {
    const { id, workspace } = await rig.begin();
    assert.equal(workspace.state, 'starting');
    const stream = await rig.events(id);
    const write = call('write', { path: 'note.txt', content: 'hello' });
    await rig.accepted(await rig.send(id, 'Go', undefined, [write, rig.bash('printf ran-; pwd')]));

    await stream.until(({ history }) => JSON.stringify(history.entries).includes('Test answer'));
    assert.equal((await rig.session(id)).workspace.state, 'starting');
    // A quiet period: the tools neither give up nor go on.
    await setTimeout(1_000);
    assert.equal(rig.bodies.length, 1, 'no tool has ended');
    assert.equal(await rig.boxState(workspace.id), 'deleted', 'and there is no sandbox yet');

    release();
    // Within the wait's limit, which is shorter than a heartbeat.
    await stream.until(({ session }) => session.workspace.state === 'running');
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    const output = JSON.stringify(rig.results());
    assert.match(output, new RegExp(`ran-/workspace/${workspace.id}`));
    assert.doesNotMatch(output, /could not|failed/i);
    assert.equal(await sandboxFile(workspace.id, 'note.txt'), 'hello');
    assert.equal(rig.creates().length, 1);
  } finally {
    release();
  }
});

test('a sandbox that could not be made fails the tool that needs it, and the next message tries again', async () => {
  await using rig = await lifecycleRig();

  rig.setIntercept(({ method, path }) =>
    method === 'PUT' && SANDBOX.test(path) ? new Response('no', { status: 400 }) : undefined,
  );

  const { id, workspace } = await rig.create();
  assert.equal(workspace.state, 'unreachable');
  await rig.accepted(await rig.send(id, 'Go', undefined, rig.bash('printf ran-once')));
  assert.equal((await rig.settled(id)).run.kind, 'completed', 'the model answered, told what went wrong');
  assert.match(JSON.stringify(rig.results()), /The sandbox could not be started\. /);

  const stream = await rig.events(id);
  await stream.until(({ session }) => session.workspace.state === 'unreachable');
  rig.setIntercept(() => undefined);
  await rig.accepted(await rig.send(id, 'Again', undefined, rig.bash('printf ran-twice')));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.lastOutput(), /ran-twice/);
  // Within the wait's limit, which is shorter than a heartbeat.
  await stream.until(({ session }) => session.workspace.state === 'running');
  const after = await rig.session(id);
  assert.deepEqual([after.workspace.id, after.workspace.state], [workspace.id, 'running']);
});

test('stopping a run ends it at once while its tool waits for the sandbox', async () => {
  await using rig = await lifecycleRig();
  const release = holdCreates(rig);

  try {
    const { id } = await rig.begin();
    const write = call('write', { path: 'ran.txt', content: 'written' });

    const { runId } = await rig.accepted(
      await rig.send(id, 'Go', undefined, [write, rig.bash('printf ran > ran.txt')]),
    );

    await waitFor(
      () => rig.snapshot(id),
      ({ live }) => JSON.stringify(live).includes('ran.txt'),
    );

    await rig.cancelled(await rig.cancel(id, runId));
    assert.equal((await rig.settled(id)).run.kind, 'cancelled');
    assert.equal(rig.creates().length, 1);

    // The sandbox still comes, without the file or the command, and the next message uses it.
    release();
    const { workspace } = await waitFor(() => rig.session(id), sandboxSettled);
    assert.equal(workspace.state, 'running');
    await rig.accepted(await rig.send(id, 'Look', undefined, rig.bash('ls ran.txt || printf never-ran')));
    await rig.settled(id);
    assert.match(rig.lastOutput(), /never-ran/);
    assert.equal(rig.creates().length, 1);
  } finally {
    release();
  }
});

test('a chat deleted while its sandbox is being made leaves none behind', async () => {
  await using rig = await lifecycleRig();
  const release = holdCreates(rig);

  try {
    const { id, workspace } = await rig.begin();
    await waitFor(() => rig.creates().length === 1, Boolean);
    await rig.retire(id);
    await rig.services().sweep();
    assert.equal((await rig.api(`/v1/sessions/${id}`)).status, 404);

    release();
    await rig.services().workspaces.idle();
    assert.equal(await rig.boxState(workspace.id), 'running');
    await rig.services().sweep();
    assert.equal(await rig.boxState(workspace.id), 'deleted');
  } finally {
    release();
  }
});

test('the clone of a new chat starts once, before any of its tools', async () => {
  await using rig = await lifecycleRig();
  const release = holdCreates(rig);

  try {
    const created = await rig.api('/v1/sessions', {
      operationId: crypto.randomUUID(),
      template: 'base',
      model,
      repo: { url: 'https://github.com/octo/app' },
    });

    assert.equal(created.status, 201, await created.clone().text());
    const { id } = CreateSessionResponse.parse(await created.json()).session;
    await rig.accepted(await rig.send(id, 'Go', undefined, rig.bash('printf the-tool')));
    await waitFor(() => rig.bodies.length === 1, Boolean);
    release();
    assert.equal((await rig.settled(id)).run.kind, 'completed');

    const commands = rig.dispatches().map(({ body }) => body);
    assert.deepEqual(
      commands.flatMap((command, at) => (command.includes('octo/app') ? [at] : [])),
      [0],
    );
    assert.ok(commands.findIndex((command) => command.includes('the-tool')) > 0);

    // A restart finds the sandbox made, and its clone started.
    await rig.restart();
    await rig.accepted(await rig.send(id, 'Again', undefined, rig.bash('printf more')));
    await rig.settled(id);
    const clones = rig.dispatches().filter(({ body }) => body.includes('octo/app'));
    assert.equal(clones.length, 1);
  } finally {
    release();
  }
});

test('what the app reads from a new sandbox waits for it too', async () => {
  await using rig = await lifecycleRig();
  const release = holdCreates(rig);

  try {
    const { id } = await rig.begin();
    let answered = false;
    const reading = rig.api(`/v1/sessions/${id}/files/search?query=note`).finally(() => (answered = true));
    // The chat answers while the read waits.
    assert.equal((await rig.session(id)).workspace.state, 'starting');
    assert.ok(!answered);
    release();
    const read = await reading;
    assert.equal(read.status, 200, await read.clone().text());
  } finally {
    release();
  }
});

test("a sandbox's home folder is looked up once, and a replacement's anew", async () => {
  await using rig = await lifecycleRig();

  const lookups = (workspaceId: string) =>
    rig.log.filter(({ path, search }) => path === `/workspaces/${workspaceId}/info` && search === '?path=.').length;

  const { id, workspace } = await rig.create();

  for (const text of ['One', 'Two']) {
    await rig.accepted(await rig.send(id, text, undefined, [rig.bash('pwd'), rig.bash('pwd')]));
    await rig.settled(id);
  }

  assert.equal(lookups(workspace.id), 1);
  await rig.expire(workspace.id);
  await rig.accepted(await rig.send(id, 'Three', undefined, rig.bash('pwd')));
  const replaced = (await rig.settled(id)).workspace;
  assert.notEqual(replaced.id, workspace.id);
  assert.equal(lookups(replaced.id), 1);
  assert.match(rig.lastOutput(), new RegExp(replaced.id));
});

/**
 * Servers on a fake of E2B's API, which has no idempotency key on create, unlike the Docker double, so only it shows a
 * second sandbox. `create` answers each create, and `listed` is what E2B's list shows, which can be late.
 */
async function fakeE2B(t: TestContext, create: () => Promise<never>) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-lost-create-'));
  const listed: { sandboxId: string }[] = [];
  const created = t.mock.method(Sandbox, 'create', create);

  t.mock.method(Sandbox, 'list', () => {
    let hasNext = true;

    return {
      get hasNext() {
        return hasNext;
      },
      nextItems: async () => {
        hasNext = false;

        return listed;
      },
    };
  });
  t.mock.method(Sandbox, 'getInfo', async () => ({ state: 'running' }));
  answerFetch(() => Response.json([]));

  const servers: ReturnType<typeof start>[] = [];

  const serve = () => {
    const running = start(dataDir, { WORKSPACE_BACKEND: 'e2b', E2B_API_KEY: 'fake', SANDBOX_LANDING_MS: '600' });
    servers.push(running);

    return running;
  };

  signIn(serve().services);
  const base = () => servers.at(-1)?.server.url ?? '';
  const operationId = crypto.randomUUID();

  return {
    listed,
    creates: () => created.mock.callCount(),
    /** Starts another server over the same data. The one before is gone without a word, as after a crash. */
    crash: () => void serve(),
    /** Creates the chat, or sends the same request again. */
    create: async () => {
      const response = await callApi(base(), '/v1/sessions', 'POST', { operationId, template: 'base', model });
      assert.ok(response.ok, await response.clone().text());

      return CreateSessionResponse.parse(await response.json()).session;
    },
    session: async (id: string) => Session.parse(await (await callApi(base(), `/v1/sessions/${id}`)).json()),
    async [Symbol.asyncDispose]() {
      for (const { server, services } of servers) {
        await server.stop(true);
        await services.close();
      }

      globalThis.fetch = realFetch;
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('a restart finds the E2B sandbox its last create made, however late it lands, and makes no second one', async (t) => {
  const lost = Promise.withResolvers<never>();
  await using e2b = await fakeE2B(t, () => lost.promise);

  try {
    const { id } = await e2b.create();
    await waitFor(() => e2b.creates() === 1, Boolean);

    // The first server never hears of its create, which lands after the second one started.
    e2b.crash();
    assert.equal((await e2b.session(id)).workspace.state, 'starting');
    // The provider finishes the old request a while after the new server is up.
    await setTimeout(200);
    e2b.listed.push({ sandboxId: 'landed-late' });

    assert.equal((await waitFor(() => e2b.session(id), sandboxSettled)).workspace.state, 'running');
    assert.equal(e2b.creates(), 1);
  } finally {
    lost.reject(new Error('the connection is gone'));
  }
});

test('a create that failed without a clear answer is looked for before another is sent, once it had time to show', async (t) => {
  await using e2b = await fakeE2B(t, () => Promise.reject(new Error('the connection is gone')));

  const { id } = await e2b.create();
  assert.equal((await waitFor(() => e2b.session(id), sandboxSettled)).workspace.state, 'unreachable');

  // Tried again at once, while E2B's list doesn't show the sandbox yet.
  assert.equal((await e2b.create()).workspace.state, 'starting');
  // E2B's list is this late.
  await setTimeout(200);
  e2b.listed.push({ sandboxId: 'made-after-all' });

  assert.equal((await waitFor(() => e2b.session(id), sandboxSettled)).workspace.state, 'running');
  assert.equal(e2b.creates(), 1);
});
