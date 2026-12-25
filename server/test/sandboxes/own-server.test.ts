import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { setNetworkSecret } from '../../src/environments/environments.ts';
import { readWorkspace } from '../../src/sandboxes/store.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { model, refusal, runEnded, waitFor } from '../support/rig.ts';
import { sandboxFile } from '../support/sandbox-reader.ts';
import { vmDouble } from '../support/vm-double.ts';

const FAST = { ROOM_RETRY_MS: '50', SANDBOX_STATE_CACHE_MS: '50' };

/** A server whose new chats get their sandbox from our own server. */
async function ownServer(settings: Record<string, string> = {}) {
  const vm = vmDouble();
  const rig = await lifecycleRig({ ...vm.settings, ...FAST, ...settings });
  rig.setIntercept(vm.intercept);

  return {
    rig,
    vm,
    async [Symbol.asyncDispose]() {
      await rig[Symbol.asyncDispose]();
      await vm[Symbol.asyncDispose]();
    },
  };
}

const waits = (rig: Rig, id: string) =>
  waitFor(
    () => rig.session(id),
    ({ workspace }) => workspace.state === 'waiting',
  );

test('chats wait in line for room, first come first served, and go on once there is some', async () => {
  await using server = await ownServer({ MAX_SANDBOXES: '1' });
  const { rig, vm } = server;
  vm.room = 2;
  const busy = [await rig.create(), await rig.create()];
  assert.equal(vm.boxes.size, 2, 'MAX_SANDBOXES is for the other providers');

  const [first, second] = [await rig.begin(), await rig.begin()];
  // Nothing needs its sandbox yet, so it is like one that sleeps.
  await waitFor(
    () => rig.session(first.id),
    ({ workspace }) => workspace.state === 'stopped',
  );

  await rig.accepted(await rig.send(first.id, 'go', undefined, rig.bash('echo first > made')));
  await waits(rig, first.id);
  await rig.accepted(await rig.send(second.id, 'go', undefined, rig.bash('echo second > made')));
  await waits(rig, second.id);

  vm.asked.length = 0;
  vm.sleep(busy[0]?.workspace.id ?? '');
  assert.equal((await rig.settled(first.id)).run.kind, 'completed');
  assert.equal(await sandboxFile(first.workspace.id, 'made'), 'first\n');
  assert.ok(!vm.asked.slice(0, vm.asked.lastIndexOf(first.workspace.id)).includes(second.workspace.id));
  assert.equal((await rig.session(second.id)).workspace.state, 'waiting', 'there was room for one');

  vm.room = 3;
  assert.equal((await rig.settled(second.id)).run.kind, 'completed');
  assert.equal(await sandboxFile(second.workspace.id, 'made'), 'second\n');
  assert.equal((await rig.session(second.id)).workspace.state, 'running');
});

test('a short restart of our server costs no chat its place in line', async () => {
  await using server = await ownServer({ SANDBOX_LANDING_MS: '50' });
  const { rig, vm } = server;
  // The first in line waits for its first sandbox, the other for one that sleeps, which it looks at before it asks.
  const slept = await rig.create();
  vm.sleep(slept.workspace.id);
  vm.room = 0;
  const fresh = await rig.begin();

  for (const { id } of [fresh, slept]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here > made')));
    await waits(rig, id);
  }

  vm.away = true;
  await Bun.sleep(400);
  vm.away = false;
  await Bun.sleep(200);
  for (const { id } of [fresh, slept]) assert.equal((await rig.session(id)).workspace.state, 'waiting');

  vm.room = 2;

  for (const { id, workspace } of [fresh, slept]) {
    await rig.settled(id);
    assert.equal(await sandboxFile(workspace.id, 'made'), 'here\n');
  }
});

test('a sandbox that cannot start leaves the line, so that the others get the room', async () => {
  await using server = await ownServer({ ROOM_WAIT_MS: '10000' });
  const { rig, vm } = server;
  const [broken, next] = [await rig.create(), await rig.create()];
  vm.room = 0;

  for (const { id, workspace } of [broken, next]) {
    vm.sleep(workspace.id);
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here > made')));
    await waits(rig, id);
  }

  vm.broken = broken.workspace.id;
  vm.room = 2;
  const since = Date.now();
  await rig.settled(next.id);
  assert.ok(Date.now() - since < 5000);
  assert.equal(await sandboxFile(next.workspace.id, 'made'), 'here\n');
  await rig.settled(broken.id);
  assert.match(JSON.stringify(rig.bodies), /could not be resumed; try again/);
});

test('a stopped run leaves the line, and nothing is made or woken for it', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  vm.room = 1;
  await rig.create();
  const { id, workspace } = await rig.begin();
  const { runId } = await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
  await waits(rig, id);

  await rig.cancelled(await rig.cancel(id, runId));
  await waitFor(() => rig.session(id), runEnded);
  vm.room = 2;
  await waitFor(
    () => rig.session(id),
    (session) => session.workspace.state !== 'waiting',
  );
  vm.asked.length = 0;
  await Bun.sleep(300);
  assert.deepEqual(vm.asked, []);
  assert.equal(vm.boxes.has(workspace.id), false);
});

test('a restart, a second message and a deleted chat leave no place in line stuck, and no command runs twice', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  vm.room = 1;
  const busy = await rig.create();
  const [deleted, waiting] = [await rig.begin(), await rig.begin()];

  for (const { id } of [deleted, waiting]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo once >> made')));
    await waits(rig, id);
  }

  await rig.accepted(await rig.submit(waiting.id, { text: 'and this', mode: 'steer' }));
  await rig.restart();
  for (const { id } of [deleted, waiting]) await waits(rig, id);

  // The way a chat is deleted: it was archived long enough ago, and the sweep finds it.
  await rig.retire(deleted.id);
  await rig.services().sweep();
  assert.equal((await rig.api(`/v1/sessions/${deleted.id}`)).status, 404);
  vm.room = 2;
  await rig.settled(waiting.id);
  assert.equal(await sandboxFile(waiting.workspace.id, 'made'), 'once\n');
  await Bun.sleep(300);
  assert.deepEqual([...vm.boxes.keys()].sort(), [busy.workspace.id, waiting.workspace.id].sort());
});

test('without room for long enough the agent is told, and an app read is refused at once', async () => {
  await using server = await ownServer({ ROOM_WAIT_MS: '300' });
  const { rig, vm } = server;
  const { id, workspace } = await rig.create();
  vm.sleep(workspace.id);
  vm.room = 0;

  const refused = await refusal(await rig.api(`/v1/sessions/${id}/files`));
  assert.equal(refused.code, 'sandbox_no_room');
  assert.equal(vm.asked.length, 2, 'the create, and one ask');

  await rig.run(id, 'go', rig.bash('true'));
  assert.match(rig.lastOutput(), /no memory left/);
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(readWorkspace(rig.services().db, workspace.id)?.state, 'stopped');
});

test('a chat keeps the sandbox provider it was made on when new ones go elsewhere', async () => {
  await using vm = vmDouble();
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1' });
  rig.setIntercept(vm.intercept);
  const old = await rig.create();
  await rig.run(old.id, 'write', rig.bash('echo kept > file'));

  await rig.restart(undefined, vm.settings);
  const young = await rig.create();
  assert.ok(vm.boxes.has(young.workspace.id));
  // It sleeps and wakes where it is, with its files, and only the sandboxes there count for its place.
  await rig.sandbox(old.workspace.id, '/stop', '{}');
  await rig.run(old.id, 'read', rig.bash('cat file'));
  assert.match(rig.lastOutput(), /kept/);

  await rig.restart(undefined, { WORKSPACE_BACKEND: 'docker' });
  await rig.run(young.id, 'write', rig.bash('echo mine > file'));
  assert.equal(await sandboxFile(young.workspace.id, 'file'), 'mine\n');

  // Each is deleted where it is.
  await rig.expire(old.workspace.id);
  await rig.expire(young.workspace.id);
  assert.equal(await rig.boxState(old.workspace.id), 'deleted');
  assert.equal(vm.boxes.has(young.workspace.id), false);
  const states = [old, young].map(({ workspace }) => readWorkspace(rig.services().db, workspace.id)?.state);
  assert.deepEqual(states, ['deleted', 'deleted']);
});

test('a key changed or deleted in Settings reaches a sandbox that sleeps, also after a failure and a restart', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const secret = '/v1/environments/dev/network-secrets/KEY';
  const save = (value: string) => rig.api(secret, { value }, 'PUT');
  await rig.api('/v1/environments/dev', {}, 'PUT');
  const access = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  setNetworkSecret(rig.services().db, 'dev', 'KEY', { value: 'old-key', ...access });
  const { id, workspace } = await rig.create('dev');
  await rig.run(id, 'go', rig.bash('true'));
  const headers = () => vm.boxes.get(workspace.id)?.headers ?? '';
  assert.match(headers(), /old-key/);

  vm.sleep(workspace.id);
  await save('new-key');
  await waitFor(headers, (sent) => sent.includes('new-key'));
  assert.equal(vm.boxes.get(workspace.id)?.state, 'stopped', 'it was not woken for it');

  vm.failing = 'headers';
  await rig.api(secret, {}, 'DELETE');
  await Bun.sleep(100);
  assert.match(headers(), /new-key/);
  vm.failing = '';
  await rig.restart();
  await waitFor(headers, (sent) => !sent.includes('new-key'));
});

test('a start gives no key to a sandbox that has them all, and opens no chat for it', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  await rig.api('/v1/environments/dev', {}, 'PUT');
  const { id, workspace } = await rig.create('dev');
  await rig.run(id, 'go', rig.bash('true'));
  const box = vm.boxes.get(workspace.id);
  assert.ok(box);
  // The keep-alive's last step after the run would open it again.
  await waitFor(() => rig.session(id), runEnded);

  await rig.restart();
  box.headers = 'untouched';
  await Bun.sleep(300);
  assert.equal(box.headers, 'untouched');
  assert.deepEqual([...rig.services().sessions['controllers'].keys()], []);
});

test('a key deleted before a first sync was finished is taken out too', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  await rig.api('/v1/environments/dev', {}, 'PUT');
  const access = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  setNetworkSecret(rig.services().db, 'dev', 'KEY', { value: 'old-key', ...access });

  // The headers arrive, and the file with the variables doesn't.
  vm.failing = 'file';
  const { workspace } = await rig.begin('dev');
  const headers = () => vm.boxes.get(workspace.id)?.headers ?? '';
  await waitFor(headers, (sent) => sent.includes('old-key'));
  await rig.services().workspaces.idle();

  await rig.api('/v1/environments/dev/network-secrets/KEY', {}, 'DELETE');
  await waitFor(headers, (sent) => sent !== '' && !sent.includes('old-key'));
});

test('a stop without room for the sandbox fails at once and takes no place in line', async () => {
  await using server = await ownServer({ COMMAND_RECONCILE_MS: '60000' });
  const { rig, vm } = server;
  const { id, workspace } = await rig.create();
  const { runId } = await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('touch began; sleep 600')));
  await waitFor(
    () => sandboxFile(workspace.id, 'began').catch(() => undefined),
    (found) => found !== undefined,
  );

  vm.sleep(workspace.id);
  vm.room = 0;
  await waitFor(
    () => rig.session(id),
    (session) => session.workspace.state === 'stopped',
  );
  await rig.cancel(id, runId);
  // Long enough for the line to ask again.
  await Bun.sleep(300);
  assert.equal(vm.asked.length, 2, 'the create, and one ask');
  assert.equal((await rig.session(id)).workspace.state, 'stopped');
});

/** A chat that runs a command, once the command has begun. */
async function working(rig: Rig, command: string) {
  const { id, workspace } = await rig.create();
  const sent = await rig.send(id, 'go', undefined, rig.bash(`echo began >> made; ${command}`));
  const { runId } = await rig.accepted(sent);
  await waitFor(() => sandboxFile(workspace.id, 'made').catch(() => undefined));

  return { id, workspace, runId, made: () => sandboxFile(workspace.id, 'made') };
}

test('a chat whose sandbox was put to sleep under a command waits in line, until its run is stopped', async () => {
  await using server = await ownServer({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { rig, vm } = server;
  const [stopped, going] = [await working(rig, 'sleep 600'), await working(rig, 'sleep 2; echo ended >> made')];
  vm.room = 0;

  for (const { id, workspace } of [stopped, going]) {
    vm.sleep(workspace.id);
    await waits(rig, id);
  }

  const later = await rig.begin();
  await rig.accepted(await rig.send(later.id, 'go', undefined, rig.bash('true')));
  await waits(rig, later.id);

  await rig.cancel(stopped.id, stopped.runId);
  await waitFor(
    () => rig.session(stopped.id),
    ({ workspace }) => workspace.state === 'stopped',
  );

  vm.asked.length = 0;
  vm.room = 1;
  assert.equal((await rig.settled(going.id)).run.kind, 'completed');
  assert.equal(await going.made(), 'began\nended\n');
  assert.ok(!vm.asked.includes(stopped.workspace.id));
  assert.equal((await rig.session(later.id)).workspace.state, 'waiting', 'it came later');
});

test('a wait in line for a command that goes on does not hold up the end of the server', async () => {
  await using server = await ownServer({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { rig, vm } = server;
  const { id, workspace, made } = await working(rig, 'sleep 2; echo ended >> made');
  vm.room = 0;
  vm.sleep(workspace.id);
  await waits(rig, id);

  vm.stuck = true;
  vm.asked.length = 0;
  await waitFor(() => vm.asked[0]);
  const since = Date.now();
  await rig.restart();
  vm.stuck = false;
  assert.ok(Date.now() - since < 5000);
  await waits(rig, id);

  vm.room = 1;
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(await made(), 'began\nended\n');
});

test('a sandbox that fell asleep a moment ago is woken before a command goes to it', async () => {
  await using server = await ownServer({ SANDBOX_STATE_CACHE_MS: '60000' });
  const { rig, vm } = server;
  const { id, workspace } = await rig.create();
  await rig.run(id, 'go', rig.bash('true'));
  assert.equal((await rig.session(id)).workspace.state, 'running');

  vm.sleep(workspace.id);
  const sandbox = await rig.services().workspaces.binding(id, workspace.id);
  assert.equal((await sandbox.exec('echo here', 5000)).stdout, 'here\n');
});

test('a sandbox that still starts when its create is answered is waited for', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  vm.boots = true;
  const { id, workspace } = await rig.begin();
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo ready > made')));
  await waitFor(() => vm.boxes.get(workspace.id));
  await Bun.sleep(300);
  assert.equal((await rig.session(id)).workspace.state, 'starting');

  vm.boot();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(await sandboxFile(workspace.id, 'made'), 'ready\n');
});

test('a new sandbox that our server deleted before anybody used it is replaced, and so is its replacement', async () => {
  await using server = await ownServer({ SANDBOX_LANDING_MS: '50' });
  const { rig, vm } = server;
  vm.fleeting = 2;
  const { id, workspace } = await rig.begin();
  await rig.services().workspaces.idle();
  assert.equal(readWorkspace(rig.services().db, workspace.id), undefined);

  await rig.run(id, 'go', rig.bash('true'));
  assert.match(rig.lastOutput(), /was deleted/);
  assert.equal(readWorkspace(rig.services().db, workspace.id)?.state, 'deleted');

  // The replacement is deleted as well before the chat gets it.
  assert.equal((await refusal(await rig.send(id, 'again'))).code, 'sandbox_not_ready');
  await rig.run(id, 'and again', rig.bash('echo here > made'));
  const { workspace: now } = await rig.session(id);
  assert.equal(await sandboxFile(now.id, 'made'), 'here\n');
  assert.deepEqual([...vm.boxes.keys()], [now.id]);
});

/** A chat with a repository whose sandbox still starts, and what of its clone the sandbox was asked to do. */
async function withRepository({ rig, vm }: Awaited<ReturnType<typeof ownServer>>) {
  vm.boots = true;

  const created = await rig.api('/v1/sessions', {
    operationId: crypto.randomUUID(),
    template: 'base',
    model,
    repo: { url: 'https://github.com/octo/app' },
  });

  assert.equal(created.status, 201, await created.clone().text());
  const { id, workspace } = CreateSessionResponse.parse(await created.json()).session;
  await waitFor(() => vm.boxes.get(workspace.id));

  return { id, workspace, clones: () => vm.commands.filter((command) => command.includes('octo/app')).length };
}

test('a look at a new sandbox that fails is made again, and its repository is still cloned', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  vm.unseen = 1;
  const { id, clones } = await withRepository(server);
  await waitFor(() => vm.unseen === 0, Boolean);
  vm.boot();
  await rig.run(id, 'go', rig.bash('true'));
  assert.equal(clones(), 1);
});

test('a new sandbox that nobody saw running is set up by the next try, which wakes it when it sleeps', async () => {
  await using server = await ownServer({ SANDBOX_LANDING_MS: '50' });
  const { rig, vm } = server;
  const { id, workspace, clones } = await withRepository(server);
  // The wait for it ends without an answer: here because it is gone for a moment.
  const box = vm.boxes.get(workspace.id);
  assert.ok(box);
  vm.boxes.delete(workspace.id);
  await rig.services().workspaces.idle();
  assert.equal(readWorkspace(rig.services().db, workspace.id), undefined);

  vm.boxes.set(workspace.id, { ...box, state: 'stopped' });
  await rig.run(id, 'go', rig.bash('true'));
  assert.equal(rig.lastResult()?.isError, false);
  assert.equal(clones(), 1);
  assert.equal(vm.boxes.get(workspace.id)?.state, 'running');
});
