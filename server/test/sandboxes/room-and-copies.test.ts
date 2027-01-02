import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { putEnvironment, setNetworkSecret, setVariable } from '../../src/environments/environments.ts';
import { sandboxTtls } from '../../src/sandboxes/settings.ts';
import { holdProvisioning, readWorkspace } from '../../src/sandboxes/store.ts';
import { boatDouble } from '../support/boat-double.ts';
import { lifecycleRig, type Rig, type SandboxRequest } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { isSubagents, newReport, toolResults } from '../support/provider-request.ts';
import { call, model, refusal, runEnded, waitFor } from '../support/rig.ts';
import { sandboxDouble } from '../support/sandbox-double.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

const FAST = { ROOM_RETRY_MS: '50', SANDBOX_LOOK_MS: '50', SANDBOX_STATE_CACHE_MS: '50' };

const isCopyCreate = ({ method, path }: SandboxRequest, parentId: string) =>
  method === 'PUT' && /^\/workspaces\/[^/]+$/.test(path) && !path.endsWith(`/${parentId}`);

/** A server whose new chats get their sandbox from a controllable double. */
async function ownServer(settings: Record<string, string> = {}) {
  const vm = sandboxDouble();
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
  await using server = await ownServer();
  const { rig, vm } = server;
  vm.room = 2;
  const busy = [await rig.create(), await rig.create()];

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

  const asks = () => rig.log.length;
  const asked = async (more: number) => {
    const before = asks();
    await waitFor(asks, (count) => count > before + more);
  };
  vm.away = true;
  await asked(4);
  vm.away = false;
  await asked(2);
  for (const { id } of [fresh, slept]) assert.equal((await rig.session(id)).workspace.state, 'waiting');

  vm.room = 2;

  for (const { id, workspace } of [fresh, slept]) {
    await rig.settled(id);
    assert.equal(await sandboxFile(workspace.id, 'made'), 'here\n');
  }
});

test('a sandbox that cannot start leaves the line, so that the others get the room', async () => {
  await using server = await ownServer({ ROOM_SILENT_MS: '1000' });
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
  await rig.settled(next.id);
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
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming cancelled run leaves room line and asks nothing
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

  // A chat that works can't be deleted, so it is stopped first.
  await rig.cancelled(await rig.cancel(deleted.id, runs.get(deleted.id)!));
  await waitFor(() => rig.session(deleted.id), runEnded);
  await rig.remove(deleted.id);
  await rig.services().sweep();
  assert.equal((await rig.api(`/v1/sessions/${deleted.id}`)).status, 404);
  vm.room = 2;
  await rig.settled(waiting.id);
  assert.equal(await sandboxFile(waiting.workspace.id, 'made'), 'once\n');
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming no sandbox is created for deleted chat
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
  assert.equal(refused.code, 'sandbox_no_memory');
  assert.equal(vm.asked.length, 2, 'the create, and one ask');

  await rig.run(id, 'go', rig.bash('true'));
  assert.match(rig.lastOutput(), /no memory left/);
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(readWorkspace(rig.services().db, workspace.id)?.state, 'stopped');
});

test('a chat keeps the sandbox provider it was made on when new ones go elsewhere', async () => {
  await using boat = boatDouble();
  await using rig = await lifecycleRig();
  rig.setIntercept(boat.intercept);
  const old = await rig.create();
  await rig.run(old.id, 'write', rig.bash('echo kept > file'));

  await rig.restart(undefined, boat.settings);
  const young = await rig.create();
  assert.ok(boat.of(young.workspace.id));
  // It sleeps and wakes where it is, with its files.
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
  assert.equal(boat.of(young.workspace.id), undefined);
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
  const pushes = () => rig.requests('POST', /\/headers$/).length;
  const before = pushes();
  await rig.api(secret, {}, 'DELETE');
  await waitFor(pushes, (count) => count > before);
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
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming server start sends no redundant headers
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
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming failed cancel takes no place in room line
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
  // oxlint-disable-next-line tests/no-wall-clock -- measures real-server shutdown duration against 10s force-stop limit
  const since = Date.now();
  await rig.restart();
  vm.stuck = false;
  // oxlint-disable-next-line tests/no-wall-clock -- asserts real-server shutdown finished under 10s force-stop limit
  assert.ok(Date.now() - since < 9_000);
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

test("a subagent wakes its parent's sandbox, also when it was seen awake a moment ago", async () => {
  await using server = await ownServer({ SANDBOX_STATE_CACHE_MS: '60000' });
  const { rig, vm } = server;
  const { id, workspace } = await rig.create();
  await rig.run(id, 'go', rig.bash('echo "not committed" > draft'));
  await rig.run(
    id,
    'look',
    call('delegate_task', { title: 'Look around', task: 'Look', isolation: 'shared', wait: true }),
  );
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
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming tool waits while booting sandbox finishes
  await Bun.sleep(300);
  assert.equal((await rig.session(id)).workspace.state, 'starting');

  vm.boot();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(await sandboxFile(workspace.id, 'made'), 'ready\n');
});

const HELLO = 'https://github.com/octo/hello';
const delegate = (title: string) => call('delegate_task', { title, task: 'Work', isolation: 'sandbox', wait: true });

/** Has a subagent end another task, and returns its report as the parent's agent reads it. */
async function reportOf(rig: Rig, id: string, child: string) {
  const { length } = rig.bodies;
  await rig.run(id, 'Go', call('thread_send', { session: child, message: 'Report again' }));

  return (await waitFor(() => rig.bodies.slice(length).map(newReport).find(Boolean))) ?? '';
}

/** The newest subagent with this title. */
const titled = async (rig: Rig, title: string) => {
  const found = (await rig.list()).sessions.find((one) => one.title === title);
  assert.ok(found, `no session "${title}"`);

  return rig.session(found.id);
};

/**
 * A chat in the middle of a merge, with every kind of file: committed, changed, staged, deleted, untracked and ignored.
 * It has a stash, a second clone with a change, and a branch of its own beside.
 */
async function midMerge(rig: Rig, environment?: string) {
  const { id, workspace } = await rig.create(environment);
  const shell = async (sandbox: string, script: string) => {
    const { code, output } = await sandboxRun(sandbox, `cd hello && ${script}`);
    assert.equal(code, 0, output);

    return output.trim();
  };

  await rig.run(
    id,
    'Set it up',
    rig.bash(`set -e
      git config --global user.name A && git config --global user.email a@example.test
      git init -q -b main other && (cd other && echo one > file && git add . && git commit -qm other && echo two > file)
      git init -q -b main hello && cd hello
      echo node_modules > .gitignore; echo old > changed; echo old > staged; echo old > deleted; echo old > both
      git add . && git commit -qm first
      git switch -qc feat/other && echo theirs > both && git commit -qam elsewhere && git switch -q main
      echo stashed > changed && git stash -q
      echo ours > both && git commit -qam ours && ! git merge -q feat/other 2>/dev/null
      mkdir node_modules && echo installed > node_modules/package
      echo new > changed; echo new > staged && git add staged; rm deleted; echo new > untracked`),
  );
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  const repos = [
    { url: HELLO, path: 'hello' },
    { url: 'https://github.com/octo/other', path: 'other' },
  ];
  rig.store(id).saveRepos({ baseUrl: HELLO, repos });

  return {
    id,
    sandbox: workspace.id,
    shell,
    /** Everything Git and the disk have in the chat's own clone. */
    whole: () =>
      shell(
        workspace.id,
        'sha256sum .git/index; export GIT_OPTIONAL_LOCKS=0; git status --porcelain; git rev-parse HEAD MERGE_HEAD stash@{0}; git ls-files -s; git branch --list main "feat/*"; grep -d skip "" *',
      ),
  };
}

// What a subagent begins with: the last commit, the ignored files, and the other clone with its change.
const BEGINS = 'git status --porcelain; cat changed staged deleted both node_modules/package; ls; cat ../other/file';
const BEGUN = 'old\nold\nold\nours\ninstalled\nboth\nchanged\ndeleted\nnode_modules\nstaged\ntwo';
const LEFT_OUT = /these changes of yours aren't there: both, changed, deleted, staged, untracked\.$/;

test("a subagent on our own server gets a copy at its parent's last commit, whose own files stay as they are", async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { db } = rig.services();
  putEnvironment(db, 'dev');
  setVariable(db, 'dev', 'GH_TOKEN', 'planted-token-that-can-push', { kind: 'client' });
  const { id, sandbox, shell, whole } = await midMerge(rig, 'dev');
  await shell(sandbox, 'touch -d 2020-01-01 .gitignore && touch .git/index.lock ../other/.git/index.lock');
  const before = await whole();
  await rig.run(id, 'Go', delegate('Fix it'));
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.match(rig.lastOutput(), LEFT_OUT);
  assert.doesNotMatch(rig.lastOutput(), /worktree/);
  assert.equal(await whole(), before);
  await shell(sandbox, 'rm .git/index.lock ../other/.git/index.lock');

  const child = await titled(rig, 'Fix it');
  const copy = child.workspace.id;
  assert.deepEqual([...vm.boxes.keys()].sort(), [sandbox, copy].sort());
  assert.ok(rig.bodies.some((body) => body.includes("what it had not committed isn't there")));
  // It has run no command yet, which would bring it variables of its own.
  assert.match(await shell(sandbox, 'cat ../.cloud-swe/env.json'), /planted-token/);
  assert.equal(await shell(copy, 'grep -rl planted-token ../.cloud-swe || true'), '');
  assert.equal(await shell(copy, BEGINS), BEGUN);
  assert.match(await shell(copy, 'git branch --show-current'), /^subagent\/fix-it-/);
  assert.equal(
    await shell(copy, 'git log --format=%s; ls .git ../other/.git | grep -E "MERGE|lock" || true'),
    'ours\nfirst',
    'no merge goes on',
  );

  // Not even the branch that is checked out counts as its work.
  assert.match(rig.lastOutput(), /It committed nothing new/);
  await rig.run(child.id, 'Go', rig.bash('cd hello && echo fixed >> deleted && git commit -qam fixed'));
  const first = await reportOf(rig, id, child.id);
  assert.match(first, / fixed\n/);
  assert.doesNotMatch(first, /other branches/);
  await waitFor(() => vm.boxes.get(copy)?.state === 'stopped', Boolean);
  assert.equal(await whole(), before);

  await shell(sandbox, 'git checkout -q HEAD deleted && git add -A && git commit -qm mine');
  await shell(sandbox, 'git merge -q --no-edit $(git branch --list "subagent/*" --format="%(refname:short)")');
  assert.equal(await shell(sandbox, 'cat changed deleted untracked'), 'new\nold\nfixed\nnew');
});

test('a subagent starts also when nobody can say what it lacks, and a changed submodule stops nothing', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox, shell } = await midMerge(rig);
  await shell(
    sandbox,
    `git add -A && git commit -qm mine && git -c protocol.file.allow=always submodule --quiet add "$PWD/../other" sub
      git commit -qm sub && cd sub && git commit -q --allow-empty -m newer && echo x > x`,
  );
  rig.setIntercept((request) =>
    request.body.includes('git clean -nd') ? new Response('from a proxy', { status: 502 }) : vm.intercept(request),
  );
  await rig.run(id, 'Go', delegate('Fix it'));
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.match(rig.lastOutput(), /could not be checked\.$/);
  assert.doesNotMatch(rig.lastOutput(), /worktree/);
  const child = await titled(rig, 'Fix it');
  await rig.run(child.id, 'Go', rig.bash('cd hello && git commit -q --allow-empty -m fixed'));
  assert.match(await reportOf(rig, id, child.id), / fixed$/m);

  // Its files are in the copy, so they aren't missing there.
  rig.setIntercept(vm.intercept);
  await rig.run(id, 'Go', delegate('Again'));
  assert.doesNotMatch(rig.lastOutput(), /last commit/);
});

test('a copy begins on its own branch at the last commit, whatever Git was in the middle of', async () => {
  await using server = await ownServer();
  const { rig } = server;
  const { id, sandbox, shell } = await midMerge(rig);
  await shell(sandbox, 'git add -A && git commit -qm mine && git format-patch -1 --stdout feat/other > ../patch');

  for (const [start, end] of [
    ['! git rebase -q feat/other', 'git rebase --abort'],
    ['! git rebase -q --apply feat/other', 'git rebase --abort'],
    ['! git am -q ../patch', 'git am --abort'],
    ['! git cherry-pick feat/other', 'git cherry-pick --abort'],
    ['! git revert --no-edit HEAD^1', 'git revert --abort'],
    ['git bisect start HEAD HEAD^1^', 'git bisect reset'],
  ] as const) {
    await shell(sandbox, `${start} >/dev/null 2>&1`);
    const [status, commit] = [await shell(sandbox, 'git status'), await shell(sandbox, 'git rev-parse HEAD')];
    await rig.run(id, 'Go', delegate(start));
    assert.doesNotMatch(rig.lastOutput(), /worktree/, start);
    const copy = (await titled(rig, start)).workspace.id;
    assert.equal(await shell(copy, 'git rev-parse HEAD'), commit, start);
    assert.match(
      await shell(copy, 'git status'),
      /^On branch subagent\/\S+\nnothing to commit, working tree clean$/,
      start,
    );
    assert.equal(await shell(sandbox, 'git status'), status, start);
    await shell(sandbox, `${end} 2>&1`);
  }
});

test('a copy is found again when the server died before its chat was written', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox } = await midMerge(rig);
  let isDying = true;
  let isSetUp = false;

  rig.setIntercept(async (request) => {
    // The script that puts the clone on the subagent's branch.
    const isSettingUp = request.body.includes('refs/cloud-swe/copied');
    if (!isDying || (!isSettingUp && request.method !== 'DELETE')) return vm.intercept(request);
    // Nothing tidies up after a server that is killed.
    if (!isSettingUp) return new Response('from a proxy', { status: 502 });
    await vm.intercept(request);
    isSetUp = true;

    return new Promise(() => {});
  });
  await rig.accepted(await rig.send(id, 'Go', undefined, delegate('Fix it')));
  await waitFor(() => isSetUp, Boolean);

  await rig.restart(async () => {
    isDying = false;
  });
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.lastOutput(), LEFT_OUT);
  const child = await titled(rig, 'Fix it');
  assert.deepEqual([...vm.boxes.keys()].sort(), [sandbox, child.workspace.id].sort());

  await rig.run(child.id, 'Go', rig.bash('cd hello && echo fixed >> changed && git commit -qam fixed'));
  assert.match(await reportOf(rig, id, child.id), / fixed\n 1 file changed/);
});

test('a server that dies while commits are on their way brings them, and the report, once', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox, shell } = await midMerge(rig);
  await rig.run(id, 'Go', delegate('Fix it'));
  const child = await titled(rig, 'Fix it');
  await rig.run(child.id, 'Go', rig.bash('cd hello && echo fixed >> changed && git commit -qam fixed'));
  let isLoaded = false;

  rig.setIntercept(async (request, forward) => {
    if (!request.body.includes('git fetch -q --no-tags --no-write-fetch-head')) return vm.intercept(request);
    await ((await vm.intercept(request)) ?? forward());
    isLoaded = true;

    // The commits are there, and the server never hears of it.
    return new Promise(() => {});
  });
  const { length } = rig.bodies;
  await rig.accepted(
    await rig.send(id, 'Go', undefined, call('thread_send', { session: child.id, message: 'Report again' })),
  );
  await waitFor(() => isLoaded, Boolean);
  assert.equal((await rig.session(id)).run.kind, 'waiting');
  assert.equal((await rig.putAwayRefusal(id)).code, 'session_not_idle');
  assert.deepEqual(rig.bodies.slice(length).map(newReport).filter(Boolean), []);

  await rig.restart(async () => rig.setIntercept(vm.intercept));
  await waitFor(() => rig.bodies.slice(length).map(newReport).find(Boolean));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  const reports = rig.bodies.slice(length).map(newReport).filter(Boolean);
  assert.equal(reports.length, 1);
  assert.match(reports[0] ?? '', / fixed\n 1 file changed/);
  assert.equal(
    await shell(sandbox, 'git branch --list "subagent/*" | wc -l && ls ../.cloud-swe | grep -c bundle || true'),
    '1\n0',
  );
});

test("a subagent's sandbox sleeps once its work was taken, never while it works, and wakes in the middle of it", async () => {
  await using server = await ownServer({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { rig, vm } = server;
  const { id, sandbox } = await midMerge(rig);
  const { spent } = sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS: 1, SANDBOX_IDLE_MINUTES: 15 }, 'docker');
  const renewed: string[] = [];

  rig.setIntercept((request) => {
    if (request.path.endsWith('/ttl') && !request.path.includes(sandbox)) renewed.push(request.body);

    return vm.intercept(request);
  });
  await rig.run(id, 'Go', delegate('Fix it'));
  await waitFor(() => renewed.at(-1)?.includes(`"ttlSeconds":${spent}`), Boolean);
  const child = await titled(rig, 'Fix it');
  const isRunning = () => vm.boxes.get(child.workspace.id)?.state === 'running';
  await waitFor(() => !isRunning(), Boolean);

  // The person has it do something while its report is on its way.
  await rig.run(child.id, 'Go', rig.bash('cd hello && echo fixed >> changed && git commit -qam fixed'));
  await rig.accepted(await rig.send(child.id, 'Go', undefined, rig.bash('sleep 2; echo slept')));
  await waitFor(() => vm.commands.some((command) => command.includes('sleep 2')), Boolean);
  assert.match(await reportOf(rig, id, child.id), / fixed\n/);
  assert.match(JSON.stringify(rig.bodies), /slept/);

  vm.sleepMs = 1000;
  await reportOf(rig, id, child.id);
  assert.ok(isRunning(), 'it still falls asleep');
  await waitFor(() => !isRunning(), Boolean);
  await rig.run(child.id, 'Go', rig.bash('echo awake'));
  assert.equal(rig.lastOutput(), 'awake\n');

  // Whoever reads its files probably reads on.
  await waitFor(() => renewed.at(-1)?.includes(`"ttlSeconds":${spent}`), Boolean);
  await rig.services().workspaces.whileActive(child.id, child.workspace.id, async () => undefined);
  assert.match(renewed.at(-1) ?? '', /"ttlSeconds":\d{3,}/);
});

test('a clone that waits for its sandbox lists no repository yet, so a stop of the server leaves none', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, workspace } = await rig.create();
  vm.sleep(workspace.id);
  vm.room = 0;
  const clone = call('git_clone', { url: 'https://github.com/octo/none' });
  await rig.accepted(await rig.send(id, 'go', undefined, clone));
  await waits(rig, id);
  assert.deepEqual((await rig.session(id)).repos, []);

  await rig.restart(async () => rig.setIntercept(vm.intercept));
  vm.room = Infinity;
  await rig.settled(id);
  assert.match(rig.lastOutput(), /Clone failed/);
  assert.deepEqual((await rig.session(id)).repos, []);
});

test("a subagent's commits wait in line for the parent's sandbox, and the report says why when it can't be woken", async () => {
  await using server = await ownServer({ ROOM_SILENT_MS: '1000' });
  const { rig, vm } = server;
  const { id, sandbox } = await midMerge(rig);
  await rig.run(id, 'Go', delegate('Fix it'));
  const child = await titled(rig, 'Fix it');
  await rig.run(child.id, 'Go', rig.bash('cd hello && echo fixed >> changed && git commit -qam fixed'));
  vm.sleep(sandbox);
  vm.broken = sandbox;
  assert.match(await reportOf(rig, id, child.id), /did not come to your clone\. [^]*They are still in its sandbox/);
  vm.broken = '';
  vm.sleep(sandbox);
  vm.room = 1;
  const report = reportOf(rig, id, child.id);
  await waits(rig, id);
  vm.room = Infinity;
  assert.match(await report, / fixed\n 1 file changed/);
});

test('a sandbox of its own needs a base repository', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id } = await rig.create();
  await rig.run(id, 'Go', delegate('Nothing to take'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(rig.lastOutput(), /needs a base repository/);
  assert.deepEqual([vm.boxes.size, (await rig.list()).sessions.length], [1, 1]);
});

/** Every way in which there certainly is no sandbox for a subagent. */
const NONE = {
  'there is no memory for one': [
    /because no sandbox of its own could be started: the sandbox server has no memory for one now\./,
    ({ vm }) => void (vm.room = 1),
  ],
  'the copy is refused': [
    /because no sandbox of its own could be started: a copy of yours could not be made\./,
    ({ rig, vm, sandbox }) =>
      rig.setIntercept((request) =>
        isCopyCreate(request, sandbox) ? Response.json({ error: 'disk_full' }, { status: 507 }) : vm.intercept(request),
      ),
  ],
  'the answer is lost and the copy is deleted': [
    /because no sandbox of its own could be started: a copy of yours could not be made\./,
    ({ rig, vm, sandbox }) =>
      rig.setIntercept(async (request) => {
        const answer = await vm.intercept(request);

        return isCopyCreate(request, sandbox) ? new Response('from a proxy', { status: 504 }) : answer;
      }),
  ],
  'the copy cannot be set up': [
    /because no sandbox of its own could be started: The copy of hello could not be put on the branch/,
    // A file where Git wants to put the copied branches.
    ({ shell, sandbox }) =>
      shell(sandbox, 'mkdir -p .git/refs/cloud-swe && touch .git/refs/cloud-swe/copied').then(() => undefined),
  ],
} satisfies Record<
  string,
  [
    RegExp,
    (it: Awaited<ReturnType<typeof ownServer>> & Awaited<ReturnType<typeof midMerge>>) => void | Promise<undefined>,
  ]
>;

for (const [cause, [told, arrange]] of Object.entries(NONE)) {
  test(`a subagent works in a worktree in its parent's sandbox when ${cause}`, async () => {
    await using server = await ownServer({ ROOM_WAIT_MS: '60000' });
    const { rig, vm } = server;
    const own = await midMerge(rig);
    const { id, sandbox, shell, whole } = own;
    await arrange({ ...server, ...own });
    const before = await whole();
    await rig.run(id, 'Go', delegate('Fix it'));
    assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
    assert.match(rig.lastOutput(), told);
    assert.match(rig.lastOutput(), /from its worktree `~\/hello-fix-it-/);
    assert.deepEqual([...vm.boxes.keys()], [sandbox]);
    assert.equal(vm.asked.filter((one) => one !== sandbox).length <= 1, true, 'it is asked for once');

    const child = await titled(rig, 'Fix it');
    assert.equal(child.workspace.id, sandbox);
    assert.equal((await rig.list()).sessions.length, 2);
    const { path } = rig.store(child.id).requireSession().worktree ?? {};
    assert.match(rig.lastOutput(), LEFT_OUT);
    assert.equal(await shell(sandbox, `cd ../${path} && ${BEGINS}`), BEGUN);
    assert.equal(await whole(), before);
  });
}

test('when nobody knows whether a copy was made, nothing is started, and the agent is told', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox, shell } = await midMerge(rig);

  rig.setIntercept(async (request) => {
    if (request.method === 'DELETE') return new Response('from a proxy', { status: 502 });
    const answer = await vm.intercept(request);

    return isCopyCreate(request, sandbox) ? new Response('from a proxy', { status: 504 }) : answer;
  });
  await rig.run(id, 'Go', delegate('Lost'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(rig.lastOutput(), /Nobody knows whether the subagent's sandbox was made/);
  assert.equal((await rig.list()).sessions.length, 1);
  assert.equal(await shell(sandbox, 'ls -d ../hello-* 2>/dev/null || true'), '');
});

test('a subagent that can work nowhere is refused with both reasons, and leaves nothing', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox, shell } = await midMerge(rig);
  vm.room = 1;
  await shell(sandbox, 'mv .git ../git && git init -q');
  await rig.run(id, 'Go', delegate('Nowhere'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(rig.lastOutput(), /no memory for one now\. Nor can it work in yours\.[^]*has no commit yet/);
  assert.deepEqual([vm.boxes.size, (await rig.list()).sessions.length], [1, 1]);
});

test('a subagent whose worktree was being copied when the server stopped gets that one, though there is room now', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id, sandbox, shell } = await midMerge(rig);
  vm.room = 1;
  // The copy waits for this lock.
  await rig.run(
    id,
    'Hold it',
    rig.bash(
      'cd hello && (exec 9<.git; flock 9; touch ../held; until [ -e ../let-go ]; do sleep 0.1; done) >/dev/null 2>&1 &',
    ),
  );
  await waitFor(() => sandboxFile(sandbox, 'held').then((held) => held !== undefined), Boolean);
  await rig.accepted(await rig.send(id, 'Go', undefined, delegate('Fix it')));
  await waitFor(() => vm.commands.some((command) => command.includes('worktree')), Boolean);
  await rig.restart();
  await shell(sandbox, 'touch ../let-go');
  vm.room = Infinity;
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.lastOutput(), /works in a worktree in your sandbox/);
  assert.deepEqual([...vm.boxes.keys()], [sandbox]);
  assert.equal(await shell(sandbox, 'ls -d ../hello-* | wc -l'), '1');
  assert.equal((await rig.list()).sessions.length, 2);
});

test('a restart while a subagent works in a worktree instead does not hide that from its parent', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id } = await midMerge(rig);
  vm.room = 1;
  let isDone = false;
  rig.setAnswer((body) =>
    modelAnswer(
      model.id,
      isSubagents(body) && !isDone
        ? [rig.bash('sleep 1')]
        : toolResults(body).length > 1 || isSubagents(body)
          ? []
          : [delegate('Fix it')],
    ),
  );
  await rig.accepted(await rig.submit(id, { text: 'Go' }));
  await waitFor(async () => (await rig.list()).sessions.length === 2, Boolean);
  await rig.restart();
  isDone = true;
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(
    rig.lastOutput(),
    /It works in a worktree in your sandbox, because no sandbox of its own could be started\.\n/,
  );
});

test('at most 4 subagents work in worktrees, also when they were to have sandboxes of their own', async () => {
  await using server = await ownServer();
  const { rig, vm } = server;
  const { id } = await midMerge(rig);
  vm.room = 1;
  // They go on for long.
  rig.setAnswer((body) => {
    if (isSubagents(body)) return modelAnswer(model.id, [rig.bash('sleep 60')]);
    const made = toolResults(body).filter(({ output }) => output.includes('is working on it')).length;
    const isRefused = toolResults(body).some(({ output }) => output.includes('subagents are at work'));

    return modelAnswer(
      model.id,
      isRefused ? [] : [call('delegate_task', { title: `Number ${made}`, task: 'Work', isolation: 'sandbox' })],
    );
  });
  await rig.accepted(await rig.submit(id, { text: 'Go' }));
  const body = await waitFor(() => rig.bodies.find((one) => one.includes('subagents are at work')));
  assert.match(
    toolResults(body).at(-1)?.output ?? '',
    /no memory for one now\. Nor can it work in yours\. 4 subagents/,
  );
  assert.equal((await rig.list()).sessions.length, 5);
});

for (const [when, isIt] of [
  ['made', (request: SandboxRequest, sandbox: string) => isCopyCreate(request, sandbox)],
  ['set up', ({ body }: SandboxRequest) => body.includes('--no-track -B')],
] as const) {
  test(`stopping a chat while a copy is ${when} for it leaves no chat and no sandbox`, async () => {
    await using server = await ownServer();
    const { rig, vm } = server;
    const { id, sandbox } = await midMerge(rig);
    const [done, heard] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

    // The sandbox server has done it, and the app server hasn't heard.
    rig.setIntercept(async (request) => {
      const answer = await vm.intercept(request);

      if (isIt(request, sandbox)) {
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
  const { id, sandbox } = await midMerge(rig, 'dev');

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
async function withRepository({ rig, vm }: Awaited<ReturnType<typeof ownServer>>, environment?: string) {
  vm.boots = true;

  const created = await rig.api('/v1/sessions', {
    operationId: crypto.randomUUID(),
    model,
    repo: { url: 'https://github.com/octo/app' },
    ...(environment && { environment }),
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

for (const { state, days } of [
  { state: 'asleep', days: 0 },
  { state: 'asleep', days: 2 },
  { state: 'deleted', days: 0 },
  { state: 'deleted', days: 2 },
])
  test(`a set-up that a stop of the server cut short goes on ${days} days later when the sandbox is ${state} since`, async () => {
    await using server = await ownServer();
    const { rig, vm } = server;
    await rig.api('/v1/environments/dev', {}, 'PUT');
    await rig.api('/v1/environments/dev/variables/STAGE', { value: 'now' }, 'PUT');
    const { id, workspace, clones } = await withRepository(server, 'dev');
    vm.boots = false;
    vm.boot();
    await rig.run(id, 'go', rig.bash('echo $STAGE'));
    // As it stands before the set-up is done.
    const { db } = rig.services();
    holdProvisioning(db, workspace.id, 'docker');
    db.sql.query('UPDATE provisioning SET since = since - ?').run(days * 24 * 3_600_000);
    await rig.restart(async () => {
      rig.setIntercept(vm.intercept);
      if (state === 'deleted') vm.boxes.delete(workspace.id);
      else vm.sleep(workspace.id);
      // It may have gone back to a save from before it had any variables.
      await sandboxRun(workspace.id, 'rm -rf .cloud-swe');
    });

    // Whoever opens the chat sees it first.
    await rig.session(id);
    await rig.run(id, 'go', rig.bash('echo $STAGE'));
    assert.equal(rig.lastOutput(), 'now\n');
    assert.equal((await rig.session(id)).workspace.id === workspace.id, state === 'asleep');
    if (state === 'asleep') assert.equal(clones(), 2, 'its set-up is done again');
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
