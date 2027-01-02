import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { call, model, sandboxSettled, waitFor } from '../support/rig.ts';
import { sandboxFile } from '../support/sandbox-reader.ts';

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
    // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming tools neither fail nor run while sandbox starts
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
  assert.equal(workspace.state, 'stopped');
  await rig.accepted(await rig.send(id, 'Go', undefined, rig.bash('printf ran-once')));
  assert.equal((await rig.settled(id)).run.kind, 'completed', 'the model answered, told what went wrong');
  assert.match(JSON.stringify(rig.results()), /The sandbox could not be started\. /);

  const stream = await rig.events(id);
  await stream.until(({ session }) => session.workspace.state === 'stopped');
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
    await rig.remove(id);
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

test('a clone that a stop of the server cut off is made again, before any tool', async () => {
  await using rig = await lifecycleRig();
  const clones = () => rig.dispatches().filter(({ body }) => body.includes('octo/app'));

  // The first one never ends.
  rig.setIntercept(({ body, path, signal }) =>
    path.endsWith('/commands') && body.includes('octo/app') && clones().length === 1
      ? new Response(
          new ReadableStream({
            start: (stream) => signal.addEventListener('abort', () => stream.error(signal.reason), { once: true }),
          }),
        )
      : undefined,
  );

  const { id } = await rig.begin(undefined, { url: 'https://github.com/octo/app' });
  await waitFor(() => clones().length === 1, Boolean);
  assert.equal((await rig.session(id)).workspace.state, 'starting');
  await rig.restart();
  await rig.run(id, 'Go', rig.bash('printf the-tool'));
  assert.equal(rig.lastOutput(), 'the-tool');
  assert.equal(clones().length, 2);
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
