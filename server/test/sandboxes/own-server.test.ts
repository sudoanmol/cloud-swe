import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { setNetworkSecret } from '../../src/environments/environments.ts';
import { readWorkspace } from '../../src/sandboxes/store.ts';
import { lifecycleRig, type Rig, type SandboxRequest } from '../support/lifecycle-rig.ts';
import { call, model, refusal, runEnded, sandboxSettled, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';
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
  const runs = new Map<string, string>();

  for (const { id } of [deleted, waiting]) {
    const { runId } = await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo once >> made')));
    runs.set(id, runId);
    await waits(rig, id);
  }

  await rig.accepted(await rig.submit(waiting.id, { text: 'and this', mode: 'steer' }));
  await rig.restart();
  for (const { id } of [deleted, waiting]) await waits(rig, id);

  // The way a chat is deleted: it was stopped, archived long enough ago, and the sweep finds it.
  await rig.cancelled(await rig.cancel(deleted.id, runs.get(deleted.id)!));
  await waitFor(() => rig.session(deleted.id), runEnded);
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

test("a subagent wakes its parent's sandbox, also when it was seen awake a moment ago", async () => {
  await using server = await ownServer({ SANDBOX_STATE_CACHE_MS: '60000' });
  const { rig, vm } = server;
  const { id, workspace } = await rig.create();
  await rig.run(id, 'go', rig.bash('echo "not committed" > draft'));
  await rig.run(id, 'look', call('delegate_task', { title: 'Look around', task: 'Look', wait: true }));
  const child = (await rig.list()).sessions.find(({ title }) => title === 'Look around');
  assert.ok(child);

  vm.wakeMs = 500;
  vm.sleep(workspace.id);
  await rig.run(child.id, 'read it', call('read', { path: 'draft' }));
  assert.match(rig.lastOutput() ?? '', /not committed/);
  assert.equal((await rig.session(child.id)).workspace.id, workspace.id);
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

const HELLO = 'https://github.com/octo/hello';
const delegate = (title: string) => call('delegate_task', { title, task: 'Work', isolation: 'sandbox', wait: true });

/** A chat with a clone it has worked in: a commit, a branch, a package that Git ignores, and changes in no commit. */
async function working(rig: Rig, environment?: string) {
  const { id, workspace } = await rig.create(environment);
  const shell = async (sandbox: string, script: string) => {
    const { code, output } = await sandboxRun(sandbox, `cd hello && ${script}`);
    assert.equal(code, 0, output);

    return output.trim();
  };

  await rig.run(
    id,
    'Set it up',
    rig.bash(`git init -q -b main hello && cd hello && git config user.name A && git config user.email a@example.test
      echo node_modules > .gitignore && git add . && git commit -qm first && git switch -qc feat/other
      git commit -q --allow-empty -m elsewhere && git switch -q main
      mkdir node_modules && echo installed > node_modules/package && echo draft >> .gitignore && echo new > untracked`),
  );
  rig.store(id).saveRepos({ baseUrl: HELLO, repos: [{ url: HELLO, path: 'hello' }] });

  return { id, sandbox: workspace.id, shell };
}

test("a subagent with a sandbox of its own on our own server gets a copy of its parent's sandbox, at the last commit", async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox, shell } = await working(rig);
  await rig.run(id, 'Go', delegate('Fix it'));
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.match(rig.lastOutput(), /didn't get your uncommitted changes/);

  const child = (await rig.list()).sessions.find(({ title }) => title === 'Fix it');
  assert.ok(child);
  const copy = (await rig.session(child.id)).workspace;
  assert.deepEqual([...vm.boxes.keys()].sort(), [sandbox, copy.id].sort());
  assert.equal(copy.state, 'running');
  const branch = await shell(copy.id, 'git branch --show-current');
  assert.match(branch, /^subagent\/fix-it-/);
  assert.equal(
    await shell(copy.id, 'cat node_modules/package .gitignore; ls'),
    'installed\nnode_modules\nnode_modules',
  );
  assert.equal(await shell(copy.id, 'git rev-parse HEAD'), await shell(sandbox, 'git rev-parse main'));
  // The parent's own work is as it was.
  assert.equal(await shell(sandbox, 'cat .gitignore untracked'), 'node_modules\ndraft\nnew');

  // Its commits come back, and the branch that came with the copy isn't taken for its work.
  await rig.run(child.id, 'Go', rig.bash('cd hello && git commit -q --allow-empty -m fixed'));
  await rig.run(id, 'Go', call('pull_subagent_commits', { session: child.id }));
  assert.match(rig.lastOutput(), / fixed$/m);
  assert.doesNotMatch(rig.lastOutput(), /other branches/);
  assert.equal(await shell(sandbox, `git log -1 --format=%s ${branch}`), 'fixed');

  // Nor is it when that branch is the one checked out there.
  await rig.run(child.id, 'Go', rig.bash('cd hello && git switch -q feat/other'));
  await rig.run(id, 'Go', call('pull_subagent_commits', { session: child.id }));
  assert.match(rig.lastOutput(), / fixed$/m);
  assert.equal(await shell(sandbox, `git log -1 --format=%s ${branch}`), 'fixed');
});

test('a copy that has no room leaves no chat, and one that cannot be set up gives way to a new sandbox', async () => {
  await using server = await ownServer({ ROOM_WAIT_MS: '60000' });
  const { rig, vm } = server;
  const { id, shell, sandbox } = await working(rig);
  vm.room = 1;
  await rig.run(id, 'Go', delegate('No room'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(rig.lastOutput(), /memory/);
  assert.deepEqual([vm.boxes.size, (await rig.list()).sessions.length], [1, 1]);

  vm.room = Infinity;
  // A file where Git wants to put the copied branches.
  await shell(sandbox, 'mkdir -p .git/refs/cloud-swe && touch .git/refs/cloud-swe/copied');
  await rig.run(id, 'Go', delegate('Broken'));
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  const child = (await rig.list()).sessions.find(({ title }) => title === 'Broken');
  assert.ok(child);
  const { workspace } = await waitFor(() => rig.session(child.id), sandboxSettled);
  await rig.services().workspaces.idle();
  assert.deepEqual([...vm.boxes.keys()].sort(), [sandbox, workspace.id].sort());
  assert.equal((await sandboxRun(workspace.id, 'ls hello/node_modules')).code, 2, 'it is no copy');
});

for (const [when, isIt] of [
  ['made', ({ path }: SandboxRequest) => path.endsWith('/copies')],
  ['set up', ({ body }: SandboxRequest) => body.includes('--no-track -B')],
] as const) {
  test(`stopping a chat while a copy is ${when} for it leaves no chat and no sandbox`, async () => {
    await using server = await ownServer();
    const { rig, vm } = server;
    const { id, sandbox } = await working(rig);
    const [done, heard] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

    // The sandbox server has done it, and the app server hasn't heard.
    rig.setIntercept(async (request) => {
      const answer = await vm.intercept(request);

      if (isIt(request)) {
        done.resolve();
        await heard.promise;
      }

      return answer;
    });

    const { runId } = await rig.accepted(await rig.send(id, 'Go', undefined, delegate('Stopped')));
    await done.promise;
    assert.equal(vm.boxes.size, 2);
    await rig.cancelled(await rig.cancel(id, runId));
    assert.equal((await rig.settled(id)).run.kind, 'cancelled');
    heard.resolve();
    await waitFor(() => vm.boxes.size === 1, Boolean);
    assert.deepEqual([...vm.boxes.keys()], [sandbox]);
    assert.equal((await rig.list()).sessions.length, 1);
  });
}

test('a copy whose chat can no longer be made is deleted', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  await rig.api('/v1/environments/dev', {}, 'PUT');
  const { id, sandbox } = await working(rig, 'dev');

  rig.setIntercept((request) => {
    if (request.body.includes('--no-track -B'))
      rig.services().db.sql.query("DELETE FROM environments WHERE name = 'dev'").run();

    return vm.intercept(request);
  });
  await rig.run(id, 'Go', delegate('Too late'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(vm.asked.length, 2, "the chat's own, and the copy");
  assert.deepEqual([...vm.boxes.keys()], [sandbox]);
  assert.equal((await rig.list()).sessions.length, 1);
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
