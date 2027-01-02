import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { SessionId, WorkspaceId } from '@cloud-swe/protocol';

import { setNetworkSecret, setVariable } from '../../src/environments/environments.ts';
import { boat } from '../../src/sandboxes/boat.ts';
import { WorkspaceError } from '../../src/sandboxes/errors.ts';
import { listSandboxes } from '../../src/sandboxes/index.ts';
import { RoomLine } from '../../src/sandboxes/room.ts';
import { installationId, readWorkspace, sessionCreation } from '../../src/sandboxes/store.ts';
import { boatDouble } from '../support/boat-double.ts';
import { baseRepo } from '../support/fakes.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { call, printed, refusal, waitFor } from '../support/rig.ts';
import { sandboxDouble } from '../support/sandbox-double.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

const FAST = { ROOM_RETRY_MS: '50', SANDBOX_STATE_CACHE_MS: '50', SANDBOX_LANDING_MS: '100', CLOUD_REST_MS: '200' };

const NO_KEYS = {
  DOCKER_SANDBOX_URL: undefined,
  DOCKER_SANDBOX_TOKEN: undefined,
};

/** A server whose new chats get their sandbox from Boat. */
async function atBoat(settings: Record<string, string> = {}) {
  const double = boatDouble();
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

const waits = (rig: Rig, id: string) =>
  waitFor(
    () => rig.session(id),
    ({ workspace }) => workspace.state === 'waiting',
  );

/** Waits until a chat waits for its sandbox's rest, which lasts exactly `ms` more by a clock that stands still. */
const restsFor = (rig: Rig, id: string, ms: number) =>
  waitFor(
    () => rig.session(id),
    // oxlint-disable-next-line tests/no-wall-clock -- callers freeze Date with mock.timers; Date.now() reads the frozen clock
    ({ workspace: { wait } }) => wait?.for === 'sandbox' && Date.parse(wait.nextTryAt ?? '') === Date.now() + ms,
  );

/** A chat whose sandbox the server knows to sleep. */
async function asleep(rig: Rig, double: ReturnType<typeof boatDouble>) {
  const chat = await rig.create();
  double.sleep(chat.workspace.id);
  await waitFor(
    () => rig.session(chat.id),
    ({ workspace }) => workspace.state === 'stopped',
  );

  return chat;
}

/** Saves a network secret in a new environment, and returns the environment's name. */
async function withKey(rig: Rig) {
  await rig.api('/v1/environments/dev', {}, 'PUT');
  const access = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  setNetworkSecret(rig.services().db, 'dev', 'KEY', { value: 'the-key', ...access });

  return 'dev';
}

test('a sandbox at Boat is made and woken without logins of the account, for this server only, and runs commands', async () => {
  await using server = await atBoat({ BOAT_SNAPSHOT: 'ours', SANDBOX_IDLE_MINUTES: '7' });
  const { rig, double } = server;
  double.address = '192.0.2.40';
  const { id, workspace } = await rig.create(await withKey(rig));
  // An address that another test's server had is corrected on the way.
  const box = double.of(workspace.id);
  assert.deepEqual(box?.inboundAllow, ['192.0.2.40']);

  const [made] = double.starts;
  assert.ok(made?.once?.startsWith(workspace.id));
  const { network, ...wanted } = Object(made?.body);
  assert.equal(network.inbound, 'boat-only');
  assert.deepEqual(wanted, {
    from: 'ours',
    name: `cloud-swe-${workspace.id}`,
    type: 'default',
    ttlSeconds: 420,
    labels: { 'cloud-swe-workspace': workspace.id, 'cloud-swe-installation': installationId(rig.services().db) },
    noEnv: true,
    failFast: true,
    monitoring: false,
  });

  await rig.run(id, 'go', rig.bash('echo hello; echo kept > file'));
  assert.match(rig.lastOutput(), /hello/);
  assert.match(double.commands[0] ?? '', /\/var\/lib\/cswe\/commands\/cloud-swe-/);

  double.sleep(workspace.id);
  await rig.run(id, 'again', rig.bash('cat file'));
  assert.match(rig.lastOutput(), /kept/);
  const woken = double.starts.filter(({ call }) => call === 'resume').map(({ body }) => body);
  assert.deepEqual(woken, [{ noEnv: true, failFast: true, keepFiles: true, ttlSeconds: 420 }]);

  // The key goes to the service on this machine, and never to Boat or into the sandbox.
  assert.match(JSON.stringify(double.tunnels.get(box?.id ?? '')?.headers), /the-key/);
  const elsewhere = rig.log.filter(({ host, path }) => host !== 'tunnels' || !/\/headers$|\/bx_\w+$/.test(path));
  assert.doesNotMatch(JSON.stringify(elsewhere), /the-key/);
});

for (const logins of [true, undefined])
  test(`nothing runs in a sandbox that ${logins ? 'holds' : 'may hold'} logins of the account, and one with work in it stays`, async () => {
    await using server = await atBoat();
    const { rig, double } = server;
    double.logins = logins;
    const { id, workspace } = await rig.begin();
    // Nobody has worked in this one.
    await waitFor(
      () => rig.log.filter(({ method, host }) => method === 'DELETE' && host === 'boat.dev').length,
      (count) => count === 1,
    );
    assert.equal(double.of(workspace.id), undefined);

    double.logins = false;
    // The next tool call gets it another one, under the same key.
    await rig.run(id, 'go', rig.bash('echo mine > kept'));
    const box = double.of(workspace.id);
    const sent = double.commands.length;

    // As it wakes, and when only its tunnel is gone.
    for (const lose of [() => double.sleep(workspace.id), () => double.tunnels.clear()]) {
      double.logins = false;
      await rig.run(id, 'go', rig.bash('true'));
      const before = double.commands.length;
      lose();
      double.logins = logins;
      if (box?.state === 'ready') box.holdsCreatorLogins = logins;
      await rig.accepted(await rig.send(id, 'again', undefined, rig.bash('touch ran')));
      await rig.settled(id);
      assert.equal(rig.lastResult()?.isError, true);
      assert.equal(double.commands.length, before);
      assert.equal(box?.state, 'archived');
      assert.equal(double.tunnels.size, 0);
    }

    assert.ok(double.commands.length > sent);
    double.logins = false;
    await rig.run(id, 'go', rig.bash('cat kept; ls'));
    assert.match(rig.lastOutput(), /mine/);
    assert.doesNotMatch(rig.lastOutput(), /ran/);
  });

test('a new sandbox that Boat lets nobody log in to is kept, and used once it does', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  let isRefused = true;
  const tried = () => rig.requests('POST', /sshkey$/).length;

  rig.setIntercept((request) =>
    isRefused && request.path.endsWith('/sshkey')
      ? Response.json({ code: 'forbidden' }, { status: 403 })
      : double.intercept(request),
  );
  const { id, workspace } = await rig.begin();
  await waitFor(tried, (times) => times >= 2);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming no second sandbox is created while sshkey is refused
  await Bun.sleep(300);
  isRefused = false;
  await rig.run(id, 'go', rig.bash('echo mine > kept'));
  assert.equal(await sandboxFile(workspace.id, 'kept'), 'mine\n');
  assert.equal(double.starts.length, 1);
});

test('a first sandbox that Boat failed to start is replaced, and never one whose files it has saved', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.fails = true;
  const { id, workspace } = await rig.begin();
  await waitFor(
    () => double.starts.length,
    (count) => count === 2,
  );
  await waitFor(
    () => rig.session(id),
    (session) => session.workspace.state !== 'starting',
  );
  double.fails = false;
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.starts.at(-1)?.call, 'create');

  double.sleep(workspace.id, 'error');
  const creation = sessionCreation(rig.services().db, id);
  assert.ok(creation);
  const env = { ...double.settings, ...NO_KEYS };
  assert.equal(await boat.recover(env, creation, AbortSignal.timeout(5000)), double.of(workspace.id)?.id);
});

test('a sandbox that Boat lost goes on from its last save, and the log says so', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  await rig.run(id, 'go', rig.bash('echo mine > kept'));
  double.sleep(workspace.id, 'error');
  const lines = await printed(async () => {
    double.refuses = 'no_ready_machine';
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('cat kept')));
    const tries = double.starts.length;
    await waitFor(
      () => double.starts.length,
      (count) => count > tries + 1,
    );
    double.refuses = '';
    await rig.settled(id);
  });
  assert.match(rig.lastOutput(), /mine/);
  assert.equal(lines.match(/Sandbox goes back to its last save/g)?.length, 1, 'however many tries the start takes');
});

test('after going back to an older save, commands get the variables of now, and the agent is told', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  await rig.api('/v1/environments/dev', {}, 'PUT');
  await rig.api('/v1/environments/dev/variables/STAGE', { value: 'old' }, 'PUT');
  const { id, workspace } = await rig.create('dev');
  await rig.run(id, 'go', rig.bash('echo $STAGE'));
  assert.match(rig.lastOutput(), /old/);
  await sandboxRun(workspace.id, 'cp -a . /tmp/saved');
  await rig.api('/v1/environments/dev/variables/STAGE', { value: 'new' }, 'PUT');
  await rig.run(id, 'go', rig.bash('echo $STAGE; echo mine > later'));
  assert.match(rig.lastOutput(), /new/);

  await sandboxRun(workspace.id, 'rm later && cp -a /tmp/saved/. .');
  double.sleep(workspace.id, 'error');
  await rig.run(id, 'go', rig.bash('echo $STAGE; ls'));
  assert.match(rig.lastOutput(), /new/);
  assert.doesNotMatch(rig.lastOutput(), /later/);
  assert.match(rig.bodies.at(-1) ?? '', /went back to its last save/);
  double.sleep(workspace.id);
  await rig.run(id, 'go', rig.bash('echo $STAGE'));
  assert.equal(rig.bodies.at(-1)?.match(/went back to its last save/g)?.length, 1, 'told once, and only of a loss');
});

test('a start goes on while Boat does not answer for some seconds', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.boots = true;
  const { id, workspace } = await rig.begin();
  await waitFor(() => double.of(workspace.id));
  let unanswered = 0;
  rig.setIntercept((request) =>
    request.host === 'boat.dev' && ++unanswered ? new Response('', { status: 502 }) : double.intercept(request),
  );
  await waitFor(
    () => unanswered,
    (count) => count > 8,
  );
  double.boot();
  rig.setIntercept(double.intercept);
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.starts.length, 1);
});

test('a command is not lost when its tunnel takes long to open', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  await rig.run(id, 'go', rig.bash('true'));
  double.tunnels.clear();
  double.connectMs = 6000;
  await rig.run(id, 'go', rig.bash('echo once >> made'));
  assert.equal(await sandboxFile(workspace.id, 'made'), 'once\n');
});

test('a create whose answer got lost is found again, and never makes a second sandbox', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.loses = true;
  const { id, workspace } = await rig.begin();
  await waitFor(() => double.of(workspace.id));
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.boxes.size, 1);
  assert.equal(double.starts.length, 1, 'its label found it');
});

test('a chat for which Boat may hold more than one sandbox gets no other one', async () => {
  await using server = await atBoat({ CLOUD_SILENT_MS: '300' });
  const { rig, double } = server;
  double.loses = true;
  // Two that carry the chat's label. Nobody can say which one is its own.
  double.twice = true;

  const log = await printed(async () => {
    const { id } = await rig.create();
    await rig.run(id, 'go', rig.bash('echo here'));
  });

  assert.match(log, /sandbox_creation_unconfirmed/);
  assert.match(rig.lastOutput(), /could not be started/);
  assert.equal(double.starts.length, 1);
});

test('a chat waits while Boat has no machine, and asks with a new key after each refusal', async () => {
  await using server = await atBoat();
  const { rig, double } = server;

  for (const code of ['no_ready_machine', 'member_limit_reached', 'IP_RATE_LIMIT_EXCEEDED']) {
    double.starts.length = 0;
    double.refuses = code;
    const { id, workspace } = await rig.begin();
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    await waits(rig, id);
    double.refuses = '';
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.equal(await sandboxFile(workspace.id, 'made'), 'done\n');
    assert.equal(new Set(double.starts.map(({ once }) => once)).size, double.starts.length);

    double.sleep(workspace.id);
    double.refuses = code;
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo again > made')));
    await waits(rig, id);
    double.refuses = '';
    await rig.settled(id);
    assert.equal(await sandboxFile(workspace.id, 'made'), 'again\n');
  }
});

test('while Boat gives no answer the chats keep their places, and go on when it does', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const [slept, other] = [await asleep(rig, double), await asleep(rig, double)];
  double.away = true;
  const fresh = await rig.begin();
  const asked = () => rig.log.filter(({ host }) => host === 'boat.dev').length;

  for (const { id } of [slept, fresh, other]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done >> made')));
    assert.equal((await waits(rig, id)).workspace.wait?.for, 'answer');
  }

  const before = asked();
  await waitFor(asked, (count) => count > before + 3);
  double.away = false;

  for (const { id, workspace } of [slept, fresh, other]) {
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.equal(await sandboxFile(workspace.id, 'made'), 'done\n');
  }
});

test('a chat gives up on a Boat that does not answer, and the time of the next begins when it is first', async () => {
  await using server = await atBoat({ CLOUD_SILENT_MS: '1000' });
  const { rig, double } = server;
  const chats = [await asleep(rig, double), await asleep(rig, double)];
  double.away = true;

  const ended = await Promise.all(
    chats.map(async ({ id }) => {
      await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
      await rig.settled(id);

      // oxlint-disable-next-line tests/no-wall-clock -- measures real-server BOAT_SILENT_MS gap between queued chats
      return Date.now();
    }),
  );
  const [first = 0, second = 0] = ended.toSorted();
  assert.ok(second - first >= 900, `${second - first} ms`);
  assert.match(JSON.stringify(rig.bodies), /could not be resumed; try again/);
});

test('a chat whose sandbox Boat refuses to start ends its wait at once, and the next gets its turn', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const [broken, next] = [await rig.create(), await rig.create()];
  double.refuses = 'no_ready_machine';

  for (const { id, workspace } of [broken, next]) {
    double.sleep(workspace.id);
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here > made')));
    await waits(rig, id);
  }

  rig.setIntercept((request) =>
    request.path.endsWith(`/${double.of(broken.workspace.id)?.id}/resume`)
      ? Response.json({ code: 'resume_failed' }, { status: 409 })
      : double.intercept(request),
  );
  double.refuses = '';
  await rig.settled(next.id);
  assert.equal(await sandboxFile(next.workspace.id, 'made'), 'here\n');
  await rig.settled(broken.id);
  assert.match(JSON.stringify(rig.bodies), /refused to resume it/);
});

test('a create that Boat still counts as going on holds up only its own chat', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.drops = true;
  double.keyMs = 2000;
  const { id, workspace } = await rig.begin();
  await waitFor(() => double.starts.length > 0, Boolean);
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo late > made')));
  await waitFor(() => double.starts.length > 1, Boolean);

  const other = await rig.begin();
  await rig.run(other.id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.of(workspace.id), undefined);
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(await sandboxFile(workspace.id, 'made'), 'late\n');
  assert.equal(new Set(double.starts.map(({ once }) => once)).size, 2, 'one key for each chat');
});

test('a chat whose create got no clear answer finds its sandbox while others wait in line', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.loses = true;
  const { id } = await rig.begin();
  await waitFor(() => double.boxes.size === 1, Boolean);
  double.refuses = 'rate_limited';
  double.retryAfter = 1200;
  const other = await rig.begin();
  await rig.accepted(await rig.send(other.id, 'go', undefined, rig.bash('true')));
  await waits(rig, other.id);

  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.starts.length, 2);
  assert.equal((await rig.session(other.id)).workspace.state, 'waiting');
});

test('chats that wait say for what and until when, nobody asks before, and those awake stay awake', async () => {
  await using server = await atBoat({ ROOM_WAIT_MS: '100' });
  const { rig, double } = server;
  const awake = await rig.create();
  assert.equal(double.of(awake.workspace.id)?.ttlSeconds, 900);
  double.refuses = 'no_ready_machine';
  double.retryAfter = 1;
  const [first, second] = [await rig.begin(), await rig.begin()];

  for (const { id } of [first, second]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    const { wait } = (await waits(rig, id)).workspace;
    assert.equal(wait?.for, 'machine');
    // oxlint-disable-next-line tests/no-wall-clock -- checks live server wait.since against current time
    assert.ok(Date.parse(wait.since) <= Date.now());
  }

  await waitFor(
    () => double.of(awake.workspace.id)?.ttlSeconds,
    (seconds) => seconds === 7200,
  );

  // Its run is over, and it stays awake all the same.
  await rig.run(awake.id, 'go', rig.bash('true'));
  assert.equal(double.of(awake.workspace.id)?.ttlSeconds, 7200);

  const asked = () => double.starts.length - 1;
  await waitFor(asked, (count) => count > 1);
  const before = asked();
  double.refuses = 'rate_limited';
  double.retryAfter = 1200;
  await waitFor(asked, (count) => count > before);
  const { wait } = (await rig.session(second.id)).workspace;
  assert.equal(wait?.for, 'starts');
  // oxlint-disable-next-line tests/no-wall-clock -- checks live server retryAfter deadline against current time
  assert.ok(Date.parse(wait.nextTryAt ?? '') > Date.now() + 1_000_000);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming no start is requested before retryAfter
  await Bun.sleep(300);
  assert.equal(asked(), before + 1);

  // The one that heard it goes, and the others still know.
  const run = (await rig.session(first.id)).run;
  assert.ok('runId' in run);
  await rig.cancel(first.id, run.runId);
  await waitFor(
    () => rig.session(first.id),
    ({ workspace }) => workspace.state !== 'waiting',
  );
  assert.deepEqual((await rig.session(second.id)).workspace.wait, wait);
  const late = await rig.begin();
  await waitFor(
    () => rig.session(late.id),
    ({ workspace }) => workspace.state === 'stopped',
  );
  assert.equal(asked(), before + 1);
});

for (const [status, code] of [
  [500, 'http_500'],
  [503, 'service_unavailable'],
] as const)
  test(`a sandbox that Boat alone refuses with ${status} holds up no other chat, and is no outage`, async () => {
    await using server = await atBoat();
    const { rig, double } = server;
    const awake = await rig.create();
    const [broken, next] = [await asleep(rig, double), await asleep(rig, double)];
    double.refusesOne.set(broken.workspace.id, { status, code });
    const of = ({ workspace }: typeof broken) => new RegExp(`/${double.of(workspace.id)?.id}/resume$`);
    const asked = () => rig.requests('POST', of(broken)).length;

    for (const { id } of [broken, next]) {
      await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here > made')));
      await waits(rig, id);
    }

    assert.equal((await rig.settled(next.id)).run.kind, 'completed');
    assert.equal(await sandboxFile(next.workspace.id, 'made'), 'here\n');
    const starts = () => rig.requests('POST', /\/resume$/).map(({ path }) => (of(next).test(path) ? 'next' : 'broken'));
    assert.equal(starts().indexOf('next'), 6, 'after six refusals of the other');

    // From now on it asks by itself, and nobody is kept from a start by it, also who never waits in line.
    double.sleep(next.workspace.id);
    await waitFor(asked, (count) => count > 7);
    await waitFor(
      () => rig.api(`/v1/sessions/${next.id}/files`),
      (response) => response.status === 200,
    );
    assert.equal((await rig.session(broken.id)).workspace.state, 'waiting');
    assert.equal(double.of(awake.workspace.id)?.ttlSeconds, 900);
  });

test('while a limit of the account is reached, the chats keep their order', async () => {
  await using server = await atBoat({ ROOM_RETRY_MS: '20' });
  const { rig, double } = server;
  const [first, second] = [await asleep(rig, double), await asleep(rig, double)];
  double.refuses = 'rate_limited';

  for (const { id } of [first, second]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
    await waits(rig, id);
  }

  const asked = () => rig.requests('POST', /\/resume$/);
  await waitFor(asked, ({ length }) => length > 7);
  double.refuses = '';
  for (const { id } of [first, second]) await rig.settled(id);
  const mine = asked().filter(({ path }) => path.includes(`/${double.of(first.workspace.id)?.id}/`));
  assert.equal(asked().length - mine.length, 1);
});

test('a sandbox that never comes up gets fewer and fewer starts, whoever asks, until it does', async (t) => {
  const restMs = 1000;
  await using server = await atBoat({ CLOUD_REST_MS: String(restMs) });
  const { rig, double } = server;
  const { id, workspace } = await asleep(rig, double);
  const other = await asleep(rig, double);
  double.fails = workspace.id;
  const starts = () => rig.requests('POST', new RegExp(`/${double.of(workspace.id)?.id}/resume$`)).length;
  const { workspaces } = rig.services();
  const { signal } = new AbortController();
  // A rest ends only when the test moves the clock.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

  await rig.run(id, 'go', rig.bash('true'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(starts(), 2);

  // The app is told at once, and a tool call, the keep-alive and what goes on after a restart wait together.
  assert.equal((await refusal(await rig.api(`/v1/sessions/${id}/files`))).code, 'sandbox_unreachable');
  const [call, keepAlive] = [
    assert.rejects(workspaces.binding(id, workspace.id, signal)),
    assert.rejects(workspaces.keepAlive(id, workspace.id, true, () => true, signal)),
  ];
  await restsFor(rig, id, restMs);

  // Nobody waits for the one that rests.
  await rig.run(other.id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(starts(), 2);
  t.mock.timers.tick(restMs);
  await Promise.race([call, keepAlive]);
  assert.equal(starts(), 3);

  // The other queued caller now waits out the doubled rest before trying.
  await restsFor(rig, id, 2 * restMs);
  t.mock.timers.tick(2 * restMs);
  await Promise.all([call, keepAlive]);
  assert.equal(starts(), 4);

  double.fails = false;
  t.mock.timers.tick(4 * restMs);
  await rig.run(id, 'go', rig.bash('echo up'));
  assert.match(rig.lastOutput(), /up/);
  assert.equal(starts(), 5);

  // It is forgotten: two at once again, though the clock stands still.
  double.sleep(workspace.id);
  double.fails = workspace.id;
  await rig.run(id, 'go', rig.bash('true'));
  assert.equal(starts(), 7);
});

test('a first sandbox that never comes up gets fewer starts too, and is made once it can be', async (t) => {
  const restMs = 1000;
  await using server = await atBoat({ CLOUD_REST_MS: String(restMs) });
  const { rig, double } = server;
  double.fails = true;
  const starts = () => rig.requests('POST', /sandboxes$|resume$/).length;
  const { workspaces } = rig.services();
  // A rest ends only when the test moves the clock.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { id, workspace } = await rig.begin();
  // It gets two at once before any call needs it.
  await workspaces.idle();
  assert.equal(starts(), 2);

  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here')));
  await restsFor(rig, id, restMs);
  t.mock.timers.tick(restMs);
  await rig.settled(id);
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(starts(), 3);

  const found = assert.rejects(workspaces.binding(id, workspace.id, new AbortController().signal));
  await restsFor(rig, id, 2 * restMs);
  t.mock.timers.tick(2 * restMs);
  await found;
  assert.equal(starts(), 4);

  double.fails = false;
  t.mock.timers.tick(4 * restMs);
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(starts(), 5);
});

test('a sandbox that may still come up from its last start does not rest', async () => {
  await using server = await atBoat({ CLOUD_REST_MS: '60000' });
  const { rig, double } = server;
  const { id, workspace } = await asleep(rig, double);
  double.fails = true;
  let isStuck = true;
  let logins = 0;
  rig.setIntercept(async (request) => {
    // The first start fails, and at the second one nobody can log in at first. Each refusal takes a while to come.
    if (request.path.endsWith('/resume') && double.starts.length === 2) double.fails = false;
    if (!isStuck || !request.path.endsWith('/sshkey')) return double.intercept(request);
    logins += 1;
    // oxlint-disable-next-line tests/no-real-time-wait -- simulates slow 502 response so second caller overlaps
    await Bun.sleep(200);

    return new Response('from a proxy', { status: 502 });
  });
  const { signal } = new AbortController();
  const ask = () => rig.services().workspaces.binding(id, workspace.id, signal);
  const first = assert.rejects(ask(), /not ready yet/);
  await waitFor(
    () => logins,
    (count) => count > 0,
  );
  const second = ask();
  await first;
  isStuck = false;
  // One that rests would be waited for beyond the limit of the test.
  await second;
  assert.equal(double.starts.length, 3);
});

test('a start that is found to have failed only after its wait counts too', async () => {
  await using server = await atBoat({ CLOUD_REST_MS: '60000' });
  const { rig, double } = server;
  const { id, workspace } = await asleep(rig, double);
  double.fails = true;
  rig.setIntercept((request) => {
    if (request.path.endsWith('/resume') && double.starts.length === 2) double.fails = false;
    if (!request.path.endsWith('/sshkey')) return double.intercept(request);

    return new Response('from a proxy', { status: 502 });
  });
  const { signal } = new AbortController();
  await assert.rejects(rig.services().workspaces.binding(id, workspace.id, signal), /not ready yet/);
  const box = double.of(workspace.id);
  assert.ok(box);
  box.state = 'error';
  await waitFor(
    () => rig.session(id),
    (chat) => chat.workspace.state === 'stopped',
  );
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here')));
  await waits(rig, id);
  assert.equal((await rig.session(id)).workspace.wait?.for, 'sandbox');
  assert.equal(double.starts.length, 3);
});

/** The line for Boat by itself, with a pause of up to 800 ms. */
const roomLine = (outage: () => void = () => undefined) =>
  new RoomLine({
    retryMs: 40,
    waitMs: 60_000,
    silentMs: 60_000,
    pauses: true,
    restMs: 200,
    changed: () => undefined,
    outage,
  });

/** The longest pause of that line. */
const PAUSE_MS = 800;

/** Has Boat refuse a sandbox so often that it asks by its own clock, which the test moves on. */
function refusedAlone({ mock }: TestContext, room: RoomLine, workspaceId: string) {
  for (let times = 1; times <= 6; times++) {
    assert.equal(room.blocked(workspaceId), undefined);
    room.heard(workspaceId, new WorkspaceError('no_machine'));
    mock.timers.tick(PAUSE_MS);
  }
}

test('a sandbox that is refused alone holds up nobody while it asks, and leaves the pause of the others alone', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const room = roomLine();
  const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<undefined>()];
  let times = 0;

  const attempt = async () => {
    times += 1;
    if (times === 1) return 'no_machine' as const;
    asked.resolve();

    return answered.promise;
  };
  refusedAlone(t, room, 'alone');
  const { signal } = new AbortController();
  const waiting = room.ask({ sessionId: 'chat', workspaceId: 'alone' }, attempt, (why) => why, { signal });
  await asked.promise;
  assert.equal(room.waitOf('alone')?.for, 'machine');
  assert.equal(room.blocked(), undefined);
  assert.equal(room.blocked('other'), undefined);

  // Boat tells another chat to wait, and then refuses this one again.
  room.heard('other', new WorkspaceError('too_many', 429, 60_000));
  room.heard('alone', new WorkspaceError('no_machine'));
  assert.equal(room.blocked('other'), 'too_many');
  answered.resolve(undefined);
  await waiting;
});

test('one more sandbox that is refused once makes no outage, and two that are refused for long do', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let outages = 0;
  const room = roomLine(() => {
    outages += 1;
  });
  const refuse = (workspaceId: string) => {
    room.heard(workspaceId, new WorkspaceError('no_machine'));
  };
  refuse('second');
  t.mock.timers.tick(PAUSE_MS);
  refusedAlone(t, room, 'first');
  refuse('first');
  assert.equal(outages, 0);
  refuse('second');
  assert.equal(outages, 1);
  assert.ok(room.isOutage());
});

test('a call that waits on after the start of another call failed still says so', async () => {
  const room = roomLine();
  const start = async () => {
    room.heard('sandbox', undefined);
    await room.untilUp('sandbox', async () => 'stopped');
  };
  await start();
  await start();
  const attempt = async () => {
    if (!room.rests('sandbox')) await start();

    return 'uncertain' as const;
  };
  const stop = new AbortController();
  const ask = () =>
    room.ask({ sessionId: 'chat', workspaceId: 'sandbox' }, attempt, (why) => why, { signal: stop.signal });
  const first = ask();
  await waitFor(
    () => room.waitOf('sandbox')?.for,
    (why) => why === 'sandbox',
  );
  const second = assert.rejects(ask(), { name: 'AbortError' });
  await first;
  await waitFor(
    () => room.waitOf('sandbox')?.for,
    (why) => why === 'sandbox',
  );
  stop.abort();
  await second;
});

test('a look that Boat gives no answer to starts no sandbox that rests', async () => {
  await using server = await atBoat({ CLOUD_REST_MS: '60000' });
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.sleep(workspace.id);
  let isSilent = true;
  rig.setIntercept((request) => {
    if (!isSilent || request.method !== 'GET' || !request.path.includes('/bx_')) return double.intercept(request);
    isSilent = false;

    return new Response('', { status: 502 });
  });
  const { signal } = new AbortController();
  const tick = rig.services().workspaces.keepAlive(id, workspace.id, true, () => true, signal);
  await assert.rejects(tick, /Keep-alive failed/);
  assert.equal(double.starts.length, 1, 'only the create');
});

test('a sandbox that Boat still saves holds up no other chat', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const [first, second] = [await asleep(rig, double), await asleep(rig, double)];
  double.refuses = 'no_ready_machine';

  for (const { id } of [first, second]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    await waits(rig, id);
  }

  double.sleep(first.workspace.id, 'archiving');
  double.refuses = '';
  assert.equal((await rig.settled(second.id)).run.kind, 'completed');
  assert.equal(await sandboxFile(second.workspace.id, 'made'), 'done\n');
  double.sleep(first.workspace.id);
  assert.equal((await rig.settled(first.id)).run.kind, 'completed');
});

test('a start that takes long holds up nobody behind it', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.refuses = 'no_ready_machine';
  const [first, second] = [await rig.begin(), await rig.begin()];

  for (const { id } of [first, second]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    await waits(rig, id);
  }

  double.boots = true;
  double.refuses = '';
  await waitFor(() => double.of(second.workspace.id));
  assert.equal((await rig.session(first.id)).workspace.state, 'starting');
  double.boot();
  for (const { id } of [first, second]) assert.equal((await rig.settled(id)).run.kind, 'completed');
});

test('a sandbox that has its start and that nobody can log in to holds up no other chat', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const asleep = await rig.create();
  double.sleep(asleep.workspace.id);
  // As when Boat has reached a limit of its own, and when it says nothing of use.
  const answers = [
    () => Response.json({ code: 'limit_reached' }, { status: 429 }),
    () => new Response('from a proxy', { status: 502 }),
  ];
  const stuck = [await rig.begin(), asleep];
  let isStuck = true;
  const refused = [0, 0];

  rig.setIntercept((request) => {
    const at = stuck.findIndex(({ workspace }) => request.path.includes(`/${double.of(workspace.id)?.id}/`));
    const answer = answers[at];
    if (!isStuck || !request.path.endsWith('/sshkey') || !answer) return double.intercept(request);
    refused[at] = (refused[at] ?? 0) + 1;

    return answer();
  });

  for (const { id } of stuck) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    assert.equal((await waits(rig, id)).workspace.wait?.for, 'answer');
  }

  // Each is found again without a start, and still can't be used.
  const before = [...refused];
  await waitFor(() => refused.every((count, at) => count > (before[at] ?? 0) + 1), Boolean);
  const starts = double.starts.length;
  const { id } = await rig.create();
  await rig.run(id, 'go', rig.bash('true'));
  assert.equal(double.starts.length, starts + 1);
  isStuck = false;
  for (const one of stuck) assert.equal((await rig.settled(one.id)).run.kind, 'completed');
  assert.equal(double.starts.length, starts + 1, 'and they needed no other start');
});

test('a second call for a sandbox that got its start waits for no other chat', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const [mine, other] = [await rig.create(), await rig.create()];
  for (const { workspace } of [mine, other]) double.sleep(workspace.id);
  double.refuses = 'no_ready_machine';
  const stop = new AbortController();
  const { workspaces } = rig.services();
  const ask = ({ id, workspace }: typeof mine) => workspaces.binding(id, workspace.id, stop.signal);
  const first = ask(mine);
  await waits(rig, mine.id);
  const others = assert.rejects(ask(other), { name: 'AbortError' });
  await waits(rig, other.id);
  let second: ReturnType<typeof ask> | undefined;
  await printed(async () => void (second = ask(mine)), /Waiting for room/);

  // Boat has one machine, and then none again.
  rig.setIntercept(async (request) => {
    const answer = await double.intercept(request);
    if (request.path.endsWith('/resume') && answer?.ok) double.refuses = 'no_ready_machine';

    return answer;
  });
  double.refuses = '';
  await first;
  // Behind the other chat it would wait beyond the limit of the test.
  await second;
  assert.equal((await rig.session(other.id)).workspace.state, 'waiting');
  stop.abort();
  await others;
});

test('a sandbox that was made and failed is no sign that Boat has machines again', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const awake = await rig.create();
  double.fails = true;
  rig.setIntercept(async (request) => {
    const answer = await double.intercept(request);
    if (request.path === '/api/v1/sandboxes' && request.method === 'POST') double.refuses = 'no_ready_machine';

    return answer;
  });

  for (const { id } of [await rig.begin(), await rig.begin()]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
    await waits(rig, id);
  }

  const renewed = () => rig.requests('PATCH', new RegExp(`/${double.of(awake.workspace.id)?.id}$`)).length;
  // oxlint-disable-next-line tests/no-wall-clock -- measures outage quiet window against live server
  const started = Date.now();
  await waitFor(renewed, (count) => count >= 1);
  // oxlint-disable-next-line tests/no-wall-clock -- computes remaining time in outage quiet window
  const left = 4000 - (Date.now() - started);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period verifying outage renews awake sandbox once and does not loop
  if (left > 0) await Bun.sleep(left);
  assert.equal(renewed(), 1, 'it is one outage');
  assert.ok(double.starts.length < 20, `${double.starts.length} starts were asked for`);
});

test('a sandbox that Boat still saves is asked for again only when it is saved', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.sleep(workspace.id, 'archiving');
  const resumes = () => double.starts.filter(({ call: how }) => how === 'resume').length;
  const looks = () => rig.requests('GET', new RegExp(`/${double.of(workspace.id)?.id}$`)).length;
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo here')));
  await waitFor(resumes, (count) => count === 1);
  const before = looks();
  await waitFor(looks, (count) => count > before + 2);
  assert.equal(resumes(), 1, 'it is only looked at');
  double.sleep(workspace.id);
  await rig.settled(id);
  assert.match(rig.lastOutput(), /here/);
  assert.equal(resumes(), 2);
});

test('a wake that Boat already works on is waited for', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.sleep(workspace.id);
  rig.setIntercept(async (request) => {
    const answer = await double.intercept(request);

    return request.path.endsWith('/resume') ? Response.json({ code: 'sandbox_resuming' }, { status: 409 }) : answer;
  });
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.starts.filter(({ call: how }) => how === 'resume').length, 1);
});

test('a chat that waits for Boat holds up none on another provider', async () => {
  const other = sandboxDouble();
  await using server = await atBoat({ ...other.settings, WORKSPACE_BACKEND: 'docker' });
  const { rig, double } = server;
  rig.setIntercept(async (request) => (await other.intercept(request)) ?? double.intercept(request));
  const own = await rig.create();
  await rig.restart(undefined, { WORKSPACE_BACKEND: 'boat' });

  double.refuses = 'no_ready_machine';
  const waiting = await rig.begin();
  await rig.accepted(await rig.send(waiting.id, 'go', undefined, rig.bash('true')));
  await waits(rig, waiting.id);
  other.sleep(own.workspace.id);
  await rig.run(own.id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal((await rig.session(waiting.id)).workspace.state, 'waiting');
  await other[Symbol.asyncDispose]();
});

test('keeping a chat awake takes a place in line, for as long as its run needs it', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const chats = [await rig.create(), await rig.create()];
  for (const { workspace } of chats) double.sleep(workspace.id);
  double.refuses = 'rate_limited';
  double.retryAfter = 1200;
  const before = double.starts.length;
  let isNeeded = true;
  const { signal } = new AbortController();
  const kept = [];

  for (const { id, workspace } of chats) {
    kept.push(rig.services().workspaces.keepAlive(id, workspace.id, true, () => isNeeded, signal));
    await waits(rig, id);
  }

  assert.equal(double.starts.length, before + 1);
  isNeeded = false;
  assert.deepEqual(await Promise.all(kept), ['stopped', 'stopped']);
  assert.equal(double.starts.length, before + 1);
});

test('the last starts are kept for messages', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.left.hour = 10;
  double.sleep(workspace.id);

  const refused = await refusal(await rig.api(`/v1/sessions/${id}/files`));
  assert.equal(refused.code, 'sandbox_no_starts');
  assert.equal(double.starts.length, 1, 'only the create');

  // One of a chat that has none yet is as much a start.
  double.refuses = 'no_ready_machine';
  const without = await rig.begin();
  await waitFor(() => double.starts.length === 2, Boolean);
  await waitFor(
    () => rig.session(without.id),
    ({ workspace: { state } }) => state === 'stopped',
  );
  double.refuses = '';
  assert.equal((await refusal(await rig.api(`/v1/sessions/${without.id}/files`))).code, 'sandbox_no_starts');
  assert.equal(double.starts.length, 2);

  // A subagent works in its parent's.
  double.left = { hour: 50, day: 11, sandboxes: 100 };
  await rig.run(
    id,
    'go',
    rig.bash(
      'git init -q -b main hello && cd hello && git -c user.name=A -c user.email=a@b.test commit -q --allow-empty -m one',
    ),
  );
  const url = 'https://github.com/octo/hello';
  rig.store(id).saveRepos({ baseUrl: url, repos: [{ url, path: 'hello' }] });
  await rig.run(id, 'go', call('delegate_task', { title: 'Help', task: 'Work', isolation: 'sandbox', wait: true }));
  assert.match(rig.lastOutput(), /too few sandbox starts are left/);
  double.sleep(workspace.id);
  assert.equal((await refusal(await rig.api(`/v1/sessions/${id}/files`))).code, 'sandbox_no_starts');

  // A bigger plan counts at once, and a person gets a start in any case.
  double.left.day = 12;
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  double.sleep(workspace.id);
  assert.equal((await rig.api(`/v1/sessions/${id}/files`)).status, 200);

  // When nobody says how many are left, Boat refuses by itself what it doesn't allow.
  rig.setIntercept(async (request) =>
    request.path.endsWith('/limits') ? new Response('from a proxy', { status: 502 }) : double.intercept(request),
  );
  double.left.day = 0;
  double.sleep(workspace.id);
  assert.equal((await rig.api(`/v1/sessions/${id}/files`)).status, 200);
});

test('a chat gives up on Boat after a time of its own, and the agent is told why', async () => {
  await using server = await atBoat({ CLOUD_WAIT_MS: '1000', ROOM_WAIT_MS: '60000' });
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.sleep(workspace.id);
  double.refuses = 'service_unavailable';
  double.retryAfter = 600;
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
  await waits(rig, id);

  await rig.settled(id);
  assert.match(rig.lastOutput(), /can't start any sandboxes/);
  assert.equal(rig.lastResult()?.isError, true);
});

test('nothing is asked of a sandbox before Boat calls it ready, though its connection is made before', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.boots = true;
  const { id, workspace } = await rig.begin();
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo ready > made')));
  await waitFor(() => double.of(workspace.id));
  const early = () => rig.requests('PUT', /\/early$/);
  /** Waits until the server has looked at the sandbox some more times, so it has acted on what it saw. */
  const seen = async () => {
    const looks = () => rig.requests('GET', new RegExp(`/${double.of(workspace.id)?.id}$`)).length;
    const before = looks();
    await waitFor(looks, (count) => count > before + 2);
  };
  await seen();
  assert.equal(early().length, 0, 'it has no machine yet');

  double.boot('provisioned');
  await waitFor(early, ({ length }) => length > 0);
  await seen();
  assert.equal(early().length, 1);
  assert.equal(rig.requests('POST', /sshkey$/).length, 0);
  assert.equal(double.commands.length, 0);

  double.boot();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(await sandboxFile(workspace.id, 'made'), 'ready\n');
});

test('a connection that was made early ends with a start that fails', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  double.boots = true;
  const { id, workspace } = await rig.begin();
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
  await waitFor(() => double.of(workspace.id));
  double.boot('provisioned');
  await waitFor(
    () => rig.requests('PUT', /\/early$/),
    ({ length }) => length > 0,
  );

  const box = double.of(workspace.id);
  assert.ok(box);
  const closed = () => rig.requests('DELETE', new RegExp(`^/v1/sandboxes/${box.id}$`));
  assert.equal(closed().length, 0);
  double.boots = false;
  box.state = 'error';
  await waitFor(closed, ({ length }) => length > 0);
});

test('a tunnel that is gone is opened again with its headers, and the command that found out runs once', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create(await withKey(rig));
  await rig.run(id, 'go', rig.bash('true'));
  const box = double.of(workspace.id);
  assert.ok(box);
  const headers = () => JSON.stringify(double.tunnels.get(box.id)?.headers);

  // The service that holds the tunnels restarted, and this server has a new address since.
  double.tunnels.clear();
  double.address = '192.0.2.99';
  await rig.run(id, 'again', rig.bash('echo once >> made'));
  assert.equal(await sandboxFile(workspace.id, 'made'), 'once\n');
  assert.deepEqual(box.inboundAllow, ['192.0.2.99']);
  assert.match(headers(), /the-key/);
  assert.equal(double.starts.length, 1);

  // Both restarted, so nobody knows the headers. This forgets them as a new process would.
  rig.setIntercept(() => Response.json({}));
  await boat.delete({ ...double.settings, ...NO_KEYS }, box.id, AbortSignal.timeout(5000));
  rig.setIntercept(double.intercept);
  double.tunnels.clear();
  const opened = () => rig.requests('PUT', new RegExp(`/sandboxes/${box.id}$`));
  const before = opened().length;
  double.sleep(workspace.id);
  await rig.run(id, 'once more', rig.bash('true'));
  assert.match(headers(), /the-key/);
  assert.match(opened()[before]?.body ?? '', /the-key/, 'a wake never opens it without them');
});

test('a key that changes while a tunnel opens is the one it has then', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create(await withKey(rig));
  await rig.run(id, 'go', rig.bash('true'));
  const box = double.of(workspace.id)?.id ?? '';
  const asked = (path: string) => rig.requests('PUT', new RegExp(`/sandboxes/${box}${path}$`)).length;
  double.tunnels.clear();
  const [opens, sets] = [asked(''), asked('/headers')];
  const access = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  const change = (value: string) => setNetworkSecret(rig.services().db, 'dev', 'KEY', { value, ...access });
  const headers = () => JSON.stringify(double.tunnels.get(box)?.headers);
  // The open tunnel is given the newer one, which takes so long that the newest gets there first.
  const [opened, arrives, acts] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  rig.setIntercept(async (request) => {
    if (request.host === 'tunnels' && request.method === 'PUT' && request.path.endsWith(`/sandboxes/${box}`)) {
      await opened.promise;
    }

    if (request.path.endsWith('/headers') && double.tunnels.has(box) && request.body.includes('newer-one')) {
      arrives.resolve();
      await acts.promise;
    }

    return double.intercept(request);
  });
  const run = rig.run(id, 'again', rig.bash('true'));
  await waitFor(() => asked('') > opens, Boolean);
  change('newer-one');
  await waitFor(() => asked('/headers') > sets, Boolean);
  assert.equal(double.tunnels.has(box), false, 'it still opens');
  opened.resolve();
  await arrives.promise;
  change('newest-one');
  await waitFor(headers, (now) => now.includes('newest-one'));
  acts.resolve();
  await run;
  assert.match(headers(), /newest-one/);
});

test('headers that nobody knows any more go in again with any change to the environments, before a command', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create(await withKey(rig));
  await rig.run(id, 'go', rig.bash('true'));
  const tunnel = double.tunnels.get(double.of(workspace.id)?.id ?? '');
  assert.ok(tunnel);

  // Both services restarted, as in the test above.
  rig.setIntercept(() => Response.json({}));
  await boat.delete({ ...double.settings, ...NO_KEYS }, double.of(workspace.id)?.id ?? '', AbortSignal.timeout(5000));
  rig.setIntercept(double.intercept);
  tunnel.headers = {};
  setVariable(rig.services().db, 'dev', 'PLAIN', 'value', { kind: 'client' });
  await waitFor(
    () => JSON.stringify(double.tunnels.get(double.of(workspace.id)?.id ?? '')?.headers).includes('the-key'),
    Boolean,
  );
});

test('calls that begin together ask Boat once whether the sandbox is awake, and one after it slept asks again', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  const { workspaces } = rig.services();
  const box = double.of(workspace.id)?.id ?? '';
  const looks = () => rig.log.filter(({ method, path }) => method === 'GET' && path.endsWith(`/${box}`)).length;
  const bind = () => workspaces.binding(id, workspace.id, AbortSignal.timeout(5000));
  const before = looks();
  await Promise.all([bind(), bind(), bind()]);
  assert.equal(looks() - before, 1);
  double.sleep(workspace.id);
  await bind();
  assert.equal(double.of(workspace.id)?.state, 'ready');
});

test("a caller in a hurry ends nobody else's wait for a tunnel, nor the search for a new address", async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { workspace } = await rig.create();
  const box = double.of(workspace.id);
  assert.ok(box);
  const sandbox = boat.open({ ...double.settings, ...NO_KEYS }, box.id);
  double.tunnels.clear();
  double.address = '192.0.2.77';
  double.connectMs = 400;

  const hurried = assert.rejects(sandbox.info('.', AbortSignal.timeout(200)));
  const patient = sandbox.info('.', AbortSignal.timeout(10_000));
  await hurried;
  assert.equal((await patient).kind, 'directory');
  assert.deepEqual(box.inboundAllow, ['192.0.2.77']);
});

test('a start that still goes on when its sandbox sleeps does not stand in for the check at the next wake', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  await rig.run(id, 'go', rig.bash('true'));
  const box = double.of(workspace.id);
  assert.ok(box);
  double.tunnels.clear();
  double.connectMs = 300;
  await assert.rejects(boat.open({ ...double.settings, ...NO_KEYS }, box.id).info('.', AbortSignal.timeout(100)), {
    name: 'TimeoutError',
  });

  const sent = double.commands.length;
  double.sleep(workspace.id);
  double.logins = true;
  await rig.accepted(await rig.send(id, 'again', undefined, rig.bash('touch ran')));
  await rig.settled(id);
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(double.commands.length, sent);
  assert.equal(box.state, 'archived');
});

test('a key deleted in Settings reaches a sandbox that sleeps when it wakes', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create(await withKey(rig));
  await rig.run(id, 'go', rig.bash('true'));
  const headers = () => JSON.stringify(double.tunnels.get(double.of(workspace.id)?.id ?? '')?.headers);
  assert.match(headers(), /the-key/);

  double.sleep(workspace.id);
  await rig.api('/v1/environments/dev/network-secrets/KEY', {}, 'DELETE');
  await rig.run(id, 'go', rig.bash('true'));
  assert.doesNotMatch(headers(), /the-key/);
});

test('sandboxes are listed from every page, and one that is gone is replaced', async () => {
  await using server = await atBoat({ SANDBOX_IDLE_MINUTES: '15' });
  const { rig, double } = server;
  double.pageSize = 1;
  const chats = [await rig.create(), await rig.create(), await rig.create()];
  const env = { ...double.settings, ...NO_KEYS };
  const installation = installationId(rig.services().db);
  const listed = await boat.list(env, installation, AbortSignal.timeout(5000));
  assert.deepEqual(
    listed.map(({ sandboxId }) => sandboxId).toSorted(),
    chats.map(({ workspace }) => double.of(workspace.id)?.id).toSorted(),
  );
  // The sweep sees none whose age nobody knows, and none of another installation, whatever Boat lists.
  const [undated, foreign, own] = chats.map(({ workspace }) => double.of(workspace.id));
  assert.ok(undated && foreign && own);
  const mark = `${foreign.workspaceId}","cloud-swe-installation":"`;
  const { createdAt } = undated;
  undated.createdAt = '';
  rig.setIntercept(async (request) => {
    const answer = await double.intercept(request);

    return answer && request.search.includes('label=')
      ? new Response((await answer.text()).replace(mark + installation, `${mark}another`))
      : answer;
  });
  const swept = await listSandboxes(env, 'boat', installation);
  assert.ok(!(swept instanceof Error));
  assert.deepEqual(
    swept.map(({ sandboxId }) => sandboxId),
    [own.id],
  );
  undated.createdAt = createdAt;
  rig.setIntercept(double.intercept);

  const [gone] = chats;
  assert.ok(gone);
  double.boxes.delete(double.of(gone.workspace.id)?.id ?? '');
  await waitFor(
    () => rig.session(gone.id),
    ({ workspace }) => workspace.state === 'deleted',
  );
  await rig.run(gone.id, 'go', rig.bash('echo new'));
  assert.match(rig.lastOutput(), /new/);
  assert.equal(readWorkspace(rig.services().db, gone.workspace.id)?.state, 'deleted');
});

const HELLO = 'https://github.com/octo/hello';
const delegate = call('delegate_task', { title: 'Fix it', task: 'Work', isolation: 'sandbox', wait: true });

/** What a script prints in a sandbox, past the server. */
async function shell(workspaceId: string, script: string) {
  const { code, output } = await sandboxRun(workspaceId, script);
  assert.equal(code, 0, output);

  return output;
}

/** A chat with a repository, files that aren't in it, and what commands of the server left. */
async function working({ rig }: Awaited<ReturnType<typeof atBoat>>) {
  const { id, workspace } = await rig.create();
  await shell(
    workspace.id,
    `set -e
    git init -q -b main hello && cd hello && git config user.name A && git config user.email a@example.test
    echo node_modules > .gitignore && echo one > file && git add . && git commit -qm one
    mkdir node_modules && echo installed > node_modules/package && echo loose > untracked && cd ..
    echo token > .npmrc; mkdir records && echo output > records/one.log`,
  );
  rig.store(id).saveRepos({ baseUrl: HELLO, repos: [{ url: HELLO, path: 'hello' }] });

  return { id, sandbox: workspace.id };
}

/** The copies that Boat was asked to start. */
const copiesOf = ({ starts }: ReturnType<typeof boatDouble>) =>
  starts.filter(({ body }) => JSON.stringify(body).includes('"from":"cloud-swe-copy-'));

test('a subagent at Boat gets what its parent has saved for it, without the records of its commands', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, sandbox } = await working(server);
  await rig.run(id, 'Go', delegate);
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.doesNotMatch(rig.lastOutput(), /worktree/);
  assert.match(
    rig.bodies.find((body) => body.includes('You have a sandbox of your own, in which')) ?? '',
    /`~\/.cache` aren't there/,
  );

  const [asked] = copiesOf(double);
  const { network: _network, ...wanted } = Object(asked?.body);
  const copy = wanted.labels['cloud-swe-workspace'];
  const installation = installationId(rig.services().db);
  assert.equal(double.boxes.size, 2);
  assert.ok(double.of(copy));
  assert.deepEqual(wanted, {
    from: double.saved[0],
    type: 'default',
    ttlSeconds: 900,
    labels: { 'cloud-swe-workspace': copy, 'cloud-swe-installation': installation },
    noEnv: true,
    keepFiles: true,
    failFast: true,
    monitoring: false,
  });
  // Boat takes no longer one.
  const [name = ''] = double.saved;
  assert.match(name, new RegExp(`^cloud-swe-copy-${installation}-[0-9a-f]{8}$`));
  assert.ok(name.length <= 63);
  assert.equal(double.names.size, 0);

  assert.equal(await shell(copy, 'cat .npmrc hello/node_modules/package; ls records'), 'token\ninstalled\n');
  assert.equal(await shell(sandbox, 'ls records'), 'one.log\n');
  assert.equal(await shell(copy, 'cd hello && git log --format=%s && ls'), 'one\nfile\nnode_modules\n');
  assert.match(rig.lastOutput(), /untracked/);
  await waitFor(() => double.of(copy)?.ttlSeconds === 60, Boolean);
  assert.equal(double.of(sandbox)?.ttlSeconds, 900);
});

/**
 * Docker, for a parent with one container, in `has` or `made`, and a network of the same name. In a copy Boat makes the
 * container again some moments after the copy is ready, and it runs when `ran` names it.
 */
const DOCKER = String.raw`if [ "$(cat parent)" = "$PWD" ]; then
  case "$*" in 'ps -a '*) cat has ;; events*type=container*=create*) cat made ;; esac
  exit
fi
case "$*" in
  events*type=container*=create*)
    [ -e /run/cswe-no-containers ] && touch blocked
    echo x >> looks
    if [ "$(wc -l < looks)" -gt 2 ] && [ ! -e never ]; then touch db; echo db; fi ;;
  events*type=container*=start*) cat ran ;;
  events*) echo db ;;
  'ps -aq') if [ -e db ]; then echo 1234; fi ;;
  'rm -f 1234') rm db; touch removed ;;
esac
`;

for (const [what, arrange, isUsed] of [
  ["is used once a container of its parent's is removed from it", 'echo name=db > has', true],
  ['is used once a container that was made during the save is removed from it', 'echo name=db > made', true],
  ["is deleted when a container of its parent's has run in it", 'echo name=db > has; echo db > ran', false],
  // Each sleep of the script counts as half a minute.
  [
    "is deleted when a container of its parent's never comes",
    "echo name=db > has; touch never; echo 'sleep() { SECONDS=$((SECONDS + 30)); }' > .bash_profile",
    false,
  ],
] as const)
  test(`a copy ${what}`, async () => {
    await using server = await atBoat();
    const { rig, double } = server;
    const { id, sandbox } = await working(server);
    await shell(
      sandbox,
      `pwd > parent; touch has made ran; ${arrange}
      cat > docker.sh <<'END'\n${DOCKER}END
      echo 'docker() { sh docker.sh "$@"; }; echo hello' >> .bash_profile`,
    );
    await rig.run(id, 'Go', delegate);
    assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
    const [asked] = copiesOf(double);
    const copy = Object(asked?.body).labels['cloud-swe-workspace'];

    if (isUsed) {
      assert.doesNotMatch(rig.lastOutput(), /worktree/);
      assert.equal(
        await shell(copy, 'ls removed blocked db /run/cswe-no-containers 2>/dev/null; true'),
        'blocked\nremoved\n',
      );
    } else {
      assert.match(rig.lastOutput(), /a copy of yours could not be made/);
      assert.equal(double.of(copy), undefined);
    }

    assert.equal(double.names.size, 0);
  });

test('a subagent waits for no clone, and gets no sandbox before there is one', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id } = await rig.create();
  // As the chat's first clone is while it is under way, or after a stop cut it off.
  rig.store(id).saveRepos(baseRepo(HELLO, 'hello'));
  await rig.run(id, 'Go', delegate);
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(rig.lastOutput(), /Your clone of .* isn't there yet/);
  assert.equal(double.starts.length, 1);
});

test("a copy whose answer gets lost is asked for again with the same key, and is the subagent's", async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, sandbox } = await working(server);
  double.loses = true;
  await rig.run(id, 'Go', delegate);
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.doesNotMatch(rig.lastOutput(), /worktree/);
  const copies = copiesOf(double);
  assert.equal(copies.length, 2);
  assert.equal(new Set(copies.map(({ once }) => once)).size, 1);
  assert.equal(double.boxes.size, 2);
  assert.ok(double.of(sandbox));
});

test('nobody can say whether there is a copy while Boat says for minutes that it still makes one', async (t) => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, sandbox } = await working(server);

  rig.setIntercept(async (request) => {
    if (request.method !== 'POST' || !request.body.includes('"from":"cloud-swe-copy-'))
      return double.intercept(request);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 151_000 });

    return Response.json({ code: 'idempotency_in_progress' }, { status: 409 });
  });
  const to = { sessionId: SessionId.parse(crypto.randomUUID()), workspaceId: WorkspaceId.parse(crypto.randomUUID()) };

  const copied = rig.services().workspaces.copy({ sessionId: id, workspaceId: sandbox }, to, {
    prepare: async () => undefined,
    signal: AbortSignal.timeout(20_000),
  });

  assert.equal(await copied, 'unknown');
  t.mock.timers.reset();
});

test('of two subagents that ask at once, only one gets the last start that is not kept', async () => {
  await using server = await atBoat({ ROOM_RETRY_MS: '10000' });
  const { rig, double } = server;
  const other = await asleep(rig, double);
  const { id } = await working(server);
  double.left.hour = 11;
  rig.setIntercept(async (request) => {
    double.boots = request.method === 'POST' && request.body.includes('"from":"cloud-swe-copy-');
    const response = await double.intercept(request);
    double.boots = false;

    return response;
  });
  const task = { task: 'Work', isolation: 'sandbox', wait: true };
  const both = ['One', 'Two'].map((title) => call('delegate_task', { title, ...task }));
  await rig.accepted(await rig.send(id, 'Go', undefined, both));
  await waitFor(() => copiesOf(double).length === 1, Boolean);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming second subagent is refused locally without asking Boat
  await Bun.sleep(300);
  // So nobody has to pause while the first one still starts.
  const log = await printed(async () => void (await rig.run(other.id, 'Go', rig.bash('echo here'))), /Run ended/);
  assert.doesNotMatch(log, /Waiting for room/);
  double.boot();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(copiesOf(double).length, 1);
  assert.equal(double.boxes.size, 3);
  assert.equal((await rig.list()).sessions.length, 4);
});

for (const [cause, told, arrange] of [
  [
    'Boat has no machine',
    /the sandbox service can start none now/,
    (double) => void (double.refuses = 'no_ready_machine'),
  ],
  [
    'the plan allows no more at once',
    /allows no more at once/,
    (double) => void Object.assign(double.left, { sandboxes: 1 }),
  ],
  ['the copy may hold logins', /a copy of yours could not be made/, (double) => void (double.logins = undefined)],
  [
    'a call after the start is refused',
    /a copy of yours could not be made/,
    (double) => void (double.refusesLogins = 'rate_limited'),
  ],
  ['the copy never starts', /a copy of yours could not be made/, (double) => void (double.fails = true)],
  ['its save fails', /a copy of yours could not be made/, (double) => void (double.saves = 'failed')],
] satisfies [string, RegExp, (double: ReturnType<typeof boatDouble>) => void][])
  test(`a subagent works in its parent's sandbox at Boat, and no copy is left, when ${cause}`, async () => {
    await using server = await atBoat();
    const { rig, double } = server;
    const { id, sandbox } = await working(server);
    arrange(double);
    await rig.run(id, 'Go', delegate);
    assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
    assert.match(rig.lastOutput(), told);
    assert.match(rig.lastOutput(), /from its worktree/);
    assert.deepEqual(
      [...double.boxes.values()].map(({ workspaceId }) => workspaceId),
      [sandbox],
    );
    assert.equal(double.names.size, 0);
    assert.ok(copiesOf(double).length <= 1);
  });

test('a chat that is stopped while Boat makes a copy for it leaves none', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, sandbox } = await working(server);
  const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

  rig.setIntercept(async (request) => {
    if (request.method === 'POST' && request.body.includes('"from":"cloud-swe-copy-')) {
      asked.resolve();
      await answered.promise;
    }

    return double.intercept(request);
  });
  const { runId } = await rig.accepted(await rig.send(id, 'Go', undefined, delegate));
  await asked.promise;
  await rig.cancelled(await rig.cancel(id, runId));
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming cancel waits instead of abandoning in-flight copy
  await Bun.sleep(200);
  answered.resolve();
  assert.equal((await rig.settled(id)).run.kind, 'cancelled');
  await waitFor(() => double.starts.length === 2 && double.boxes.size === 1, Boolean);
  assert.ok(double.of(sandbox));
  assert.equal((await rig.list()).sessions.length, 1);
});

test('a chat that is stopped while Boat saves its sandbox gets no copy, and leaves no name', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id } = await working(server);
  double.saves = 'saving';
  const { runId } = await rig.accepted(await rig.send(id, 'Go', undefined, delegate));
  await waitFor(() => double.names.size === 1, Boolean);
  await rig.cancelled(await rig.cancel(id, runId));
  // Boat keeps the name until the save is done.
  assert.equal((await rig.settled(id)).run.kind, 'cancelled');
  assert.equal(double.names.size, 1);
  double.saves = 'ready';
  await waitFor(() => double.names.size === 0, Boolean);
  assert.equal(copiesOf(double).length, 0);
  assert.equal(double.boxes.size, 1);
});

test('what a restart left of a copy goes with the next try, also with one that is refused', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, sandbox } = await working(server);
  const { workspaces } = rig.services();
  const to = { sessionId: SessionId.parse(crypto.randomUUID()), workspaceId: WorkspaceId.parse(crypto.randomUUID()) };
  const from = { sessionId: id, workspaceId: sandbox };
  const copy = () => workspaces.copy(from, to, { prepare: async () => undefined, signal: AbortSignal.timeout(20_000) });
  const first = await copy();
  await shell(sandbox, 'echo later > later');
  const second = await copy();
  assert.ok(typeof first !== 'string' && typeof second !== 'string');
  assert.equal(await shell(to.workspaceId, 'cat later'), 'later\n');
  assert.equal(double.boxes.size, 2);
  double.left.hour = 10;
  assert.equal(await copy(), 'no_starts');
  assert.equal(double.boxes.size, 1);
});

test('the sweep deletes the names that copies of this installation left, and no others', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id } = await working(server);
  const mine = [1, 2].map((n) => `cloud-swe-copy-${installationId(rig.services().db)}-0123abc${n}`);
  const others = ['cloud-swe', `cloud-swe-copy-${crypto.randomUUID()}-0123abcd`];
  for (const name of [...mine, ...others]) double.names.set(name, 'bx_somebody');
  await rig.services().sweep();
  assert.deepEqual([...double.names.keys()], others);

  // One that a copy still needs stays.
  double.saves = 'saving';
  await rig.accepted(await rig.send(id, 'Go', undefined, delegate));
  await waitFor(() => double.names.size === 3, Boolean);
  await rig.services().sweep();
  assert.equal(double.names.size, 3);
  double.saves = 'ready';
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.deepEqual([...double.names.keys()], others);
});

test('parallel subagents in one turn share a single Boat save and each gets its own copy', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id } = await working(server);
  const task = { task: 'Work', isolation: 'sandbox', wait: true };
  const three = ['One', 'Two', 'Three'].map((title) => call('delegate_task', { title, ...task }));

  await rig.run(id, 'Go', three);
  const copies = copiesOf(double);
  assert.equal(double.saved.length, 1, 'all three subagents share one Boat save');
  assert.equal(copies.length, 3);
  assert.equal(new Set(copies.map(({ once }) => once)).size, 3, 'each copy uses its own idempotency key');
  assert.equal(double.boxes.size, 4);
  assert.equal(double.names.size, 0);
});

test('an early Boat save is reused by a matching batch copy and dropped when unused', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, sandbox } = await working(server);
  const { workspaces } = rig.services();

  const unused = workspaces.prepareCopy(id, sandbox);
  assert.ok(unused);
  await waitFor(() => double.saved.length === 1, Boolean);
  unused.release();
  await waitFor(() => double.names.size === 0, Boolean);

  const reused = workspaces.prepareCopy(id, sandbox);
  assert.ok(reused);
  await waitFor(() => double.saved.length === 2, Boolean);
  reused.bind('turn-99');

  const to = { sessionId: SessionId.parse(crypto.randomUUID()), workspaceId: WorkspaceId.parse(crypto.randomUUID()) };
  const copied = await workspaces.copy({ sessionId: id, workspaceId: sandbox }, to, {
    batch: 'turn-99',
    prepare: async () => undefined,
    signal: AbortSignal.timeout(20_000),
  });
  assert.ok(typeof copied !== 'string');
  assert.equal(double.saved.length, 2, 'copy reused the early save instead of taking a second one');
  reused.release();
  await waitFor(() => double.names.size === 0, Boolean);
});
