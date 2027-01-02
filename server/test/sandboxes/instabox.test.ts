// What InstaBox does in its own way. What it shares with every cloud provider is in boat.test.ts.

import assert from 'node:assert/strict';
import test from 'node:test';

import { setNetworkSecret } from '../../src/environments/environments.ts';
import { instabox, instaboxApi } from '../../src/sandboxes/instabox.ts';
import { installationId } from '../../src/sandboxes/store.ts';
import { instaboxDouble } from '../support/instabox-double.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { call, refusal, waitFor } from '../support/rig.ts';
import { sandboxRun } from '../support/sandbox-reader.ts';

const FAST = { ROOM_RETRY_MS: '50', SANDBOX_STATE_CACHE_MS: '50', SANDBOX_LANDING_MS: '100', CLOUD_REST_MS: '200' };

const NO_KEYS = { INSTABOX_SNAPSHOT: 'cloud-swe', DOCKER_SANDBOX_URL: undefined, DOCKER_SANDBOX_TOKEN: undefined };

/** A server whose new chats get their sandbox from InstaBox. */
async function atInstaBox(settings: Record<string, string> = {}) {
  const double = instaboxDouble();
  const rig = await lifecycleRig({ ...double.settings, ...FAST, ...settings });
  rig.setIntercept(double.intercept);

  return {
    rig,
    double,
    async [Symbol.asyncDispose]() {
      await rig[Symbol.asyncDispose]();
      await double[Symbol.asyncDispose]();
    },
  };
}

const callsOf = ({ changes }: ReturnType<typeof instaboxDouble>, name: string) =>
  changes.filter(({ call: one }) => one === name);

test('a sandbox at InstaBox is made without anything of the account, reached through the gateway, and wakes', async () => {
  await using server = await atInstaBox({ SANDBOX_IDLE_MINUTES: '15' });
  const { rig, double } = server;
  const image = (id: string, name: string, status: string, day: number) => ({
    id,
    name,
    status,
    createdAt: `2026-12-${day}T00:00:00Z`,
  });
  double.images = [
    image('sn_old', 'cloud-swe-00000000', 'ready', 10),
    image('sn_new', 'cloud-swe-11111111', 'ready', 20),
    // Another server's, and one that isn't saved yet.
    image('sn_other', 'cloud-swe-two-22222222', 'ready', 21),
    image('sn_early', 'cloud-swe-33333333', 'pending', 22),
  ];
  await rig.api('/v1/environments/dev', {}, 'PUT');
  const access = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  setNetworkSecret(rig.services().db, 'dev', 'KEY', { value: 'the-key', ...access });
  const { id, workspace } = await rig.create('dev');
  const box = double.of(workspace.id);
  assert.ok(box);

  const [made] = double.changes;
  assert.ok(made?.once?.startsWith(workspace.id));
  assert.deepEqual(made?.body, {
    snapshotId: 'sn_new',
    metadata: { 'cloud-swe-workspace': workspace.id, 'cloud-swe-installation': installationId(rig.services().db) },
    vault: false,
    secrets: [],
    envSecrets: [],
    autoSuspendAfterSeconds: 300,
    failFast: true,
  });
  // Once the lease ends it stays awake for five minutes more.
  assert.equal(box.lease, 600);

  await rig.run(id, 'go', rig.bash('echo kept > file'));
  double.sleep(workspace.id);
  await rig.run(id, 'again', rig.bash('cat file'));
  assert.match(rig.lastOutput(), /kept/);
  assert.equal(callsOf(double, 'start').length, 1);

  // The key goes to the service on this machine alone, and so does the token, which lets anybody in.
  assert.match(JSON.stringify(double.tunnels.get(box.id)?.headers), /the-key/);
  const elsewhere = rig.log.filter(({ host, path }) => host !== 'tunnels' || !/\/headers$|\/m_\w+$/.test(path));
  assert.doesNotMatch(JSON.stringify(elsewhere), /the-key|ibt_/);
});

test('nothing runs in a sandbox at InstaBox that may hold secrets of the account', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  double.keepsVault = true;
  await rig.begin();
  await waitFor(
    () => callsOf(double, 'delete').length,
    (count) => count === 1,
  );
  assert.equal(double.commands.length, 0);
});

test('a sandbox whose answer got lost is found again, and a key whose sandbox was deleted since makes another one', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  double.loses = true;
  const { workspace } = await rig.create();
  assert.equal(double.boxes.size, 1);

  const env = { ...double.settings, ...NO_KEYS };
  const wanted = { workspaceId: workspace.id, labels: { 'cloud-swe-workspace': workspace.id } };
  const make = () => instaboxApi.make(env, wanted, 'one-key', AbortSignal.timeout(5000));
  const made = await make();
  assert.equal(await make(), made);
  for (const box of double.boxes.values()) box.state = 'deleted';
  const other = await make();
  assert.notEqual(other, made);
  assert.equal(await make(), other);
});

test('the plan is asked for each time, and one without a choice of the idle time gets none', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  double.tier = 'free';
  await rig.create();
  assert.ok(!('autoSuspendAfterSeconds' in Object(callsOf(double, 'create')[0]?.body)));
  double.tier = 'pro';
  await rig.create();
  assert.equal(Object(callsOf(double, 'create').at(-1)?.body).autoSuspendAfterSeconds, 300);
});

test('a chat waits while InstaBox has no machine or allows no more, and goes on by itself', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;

  for (const [status, code, kind] of [
    [503, 'no_capacity', 'machine'],
    [429, 'quota_exceeded', 'limit'],
    [429, 'rate_limited', 'starts'],
  ] as const) {
    double.refuses = { status, code };
    const { id } = await rig.begin();
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here')));
    const { workspace } = await waitFor(
      () => rig.session(id),
      (session) => session.workspace.state === 'waiting',
    );
    assert.equal(workspace.wait?.for, kind, code);
    double.refuses = undefined;
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.match(rig.lastOutput(), /here/);
  }
});

test('one that is still being paused is woken once that is done', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.sleep(workspace.id, 'suspending');
  const starts = () => double.changes.filter(({ call }) => call === 'start').length;
  const looks = () => rig.requests('GET', new RegExp(`/${double.of(workspace.id)?.id}$`)).length;
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here')));
  await waitFor(starts, (count) => count === 1);
  const before = looks();
  await waitFor(looks, (count) => count > before + 2);
  assert.equal(starts(), 1);
  assert.equal(double.commands.length, 0);
  double.sleep(workspace.id);
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.lastOutput(), /here/);
});

test('sandboxes at InstaBox are listed from every page', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  const chats = [await rig.create(), await rig.create(), await rig.create()];
  const env = { ...double.settings, ...NO_KEYS };
  const listed = await instabox.list(env, installationId(rig.services().db), AbortSignal.timeout(5000));
  assert.deepEqual(
    listed.map(({ sandboxId }) => sandboxId).toSorted(),
    chats.map(({ workspace }) => double.of(workspace.id)?.id).toSorted(),
  );
});

test('the last new sandboxes of a day are kept for messages, and a wake is none', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.starts.included = 10;
  double.sleep(workspace.id);
  assert.equal((await rig.api(`/v1/sessions/${id}/files`)).status, 200);

  double.refuses = { status: 503, code: 'no_capacity' };
  const without = await rig.begin();
  await waitFor(
    () => rig.session(without.id),
    ({ workspace: { state } }) => state === 'stopped' || state === 'waiting',
  );
  await rig.api(`/v1/sessions/${without.id}/stop`, {});
  double.refuses = undefined;
  assert.equal((await refusal(await rig.api(`/v1/sessions/${without.id}/files`))).code, 'sandbox_no_starts');
});

/** What a script prints in a sandbox, past the server. */
async function shell(workspaceId: string, script: string) {
  const { code, output } = await sandboxRun(workspaceId, script);
  assert.equal(code, 0, output);

  return output;
}

const HELLO = 'https://github.com/octo/hello';
const delegate = call('delegate_task', { title: 'Fix it', task: 'Work', isolation: 'sandbox', wait: true });

/** A chat with a repository, and with Docker: one container, which `ran` names if it has run in a copy. */
async function working(rig: Rig, ran = '') {
  const { id, workspace } = await rig.create();
  await shell(
    workspace.id,
    `set -e
    git init -q -b main hello && cd hello && git config user.name A && git config user.email a@example.test
    echo one > file && git add . && git commit -qm one && cd ..
    mkdir records; touch db; echo '${ran}' > ran
    cat > docker.sh <<'END'
case "$*" in
  events*=start*) cat ran ;;
  'ps -aq') if [ -e db ]; then echo 1234; fi ;;
  'rm -f 1234') rm db; touch removed ;;
esac
END
    echo 'docker() { sh docker.sh "$@"; }; echo hello' >> .bash_profile`,
  );
  rig.store(id).saveRepos({ baseUrl: HELLO, repos: [{ url: HELLO, path: 'hello' }] });

  return { id, sandbox: workspace.id };
}

test('a subagent at InstaBox gets a fork of its parent, without its containers', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  const { id, sandbox } = await working(rig);
  await rig.run(id, 'Go', delegate);
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.doesNotMatch(rig.lastOutput(), /worktree/);
  const [asked] = callsOf(double, 'fork');
  const { metadata, ...body } = Object(asked?.body);
  assert.deepEqual(body, { elsewhere: 'allow', secrets: [], envSecrets: [] });
  const copy = metadata['cloud-swe-workspace'];
  assert.notEqual(copy, sandbox);
  assert.equal(double.boxes.size, 2);
  assert.equal(await shell(copy, 'cd hello && git log --format=%s'), 'one\n');
  assert.equal(await shell(copy, 'ls db removed 2>/dev/null; true'), 'removed\n');
  assert.equal(await shell(sandbox, 'ls db removed 2>/dev/null; true'), 'db\n');
  const told = rig.bodies.find((sent) => sent.includes('You have a sandbox of your own, in which')) ?? '';
  assert.match(told, /That agent's `\/tmp` isn't there/);
});

for (const [cause, told, arrange, ran] of [
  ['no machine has room for a fork', /can start none now/, (double) => void (double.refusesFork = true), ''],
  ['a container of its parent ran in it', /could not be made/, () => undefined, 'db'],
  ['the plan allows no more', /allows no more at once/, (double) => void (double.limits.maxMachines = 1), ''],
] satisfies [string, RegExp, (double: ReturnType<typeof instaboxDouble>) => void, string][])
  test(`a subagent works in its parent's sandbox at InstaBox when ${cause}`, async () => {
    await using server = await atInstaBox();
    const { rig, double } = server;
    const { id, sandbox } = await working(rig, ran);
    arrange(double);
    await rig.run(id, 'Go', delegate);
    assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
    assert.match(rig.lastOutput(), told);
    assert.match(rig.lastOutput(), /from its worktree/);
    assert.deepEqual(
      [...double.boxes.values()].flatMap(({ state, workspaceId }) => (state === 'deleted' ? [] : [workspaceId])),
      [sandbox],
    );
  });

test('parallel subagents at InstaBox share the copy note and fork without falling back', async () => {
  await using server = await atInstaBox();
  const { rig, double } = server;
  const { id } = await working(rig);
  const task = { task: 'Work', isolation: 'sandbox', wait: true };
  const both = ['One', 'Two'].map((title) => call('delegate_task', { title, ...task }));

  await rig.run(id, 'Go', both);
  assert.equal(callsOf(double, 'fork').length, 2);
  assert.equal(double.boxes.size, 3);
  assert.doesNotMatch(rig.lastOutput(), /worktree/);
});
