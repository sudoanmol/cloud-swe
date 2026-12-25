import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionId, WorkspaceId } from '@cloud-swe/protocol';

import { setNetworkSecret } from '../../src/environments/environments.ts';
import { boat } from '../../src/sandboxes/boat.ts';
import { listSandboxes } from '../../src/sandboxes/index.ts';
import { installationId, readWorkspace, sessionCreation } from '../../src/sandboxes/store.ts';
import { boatDouble } from '../support/boat-double.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { call, printed, refusal, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';
import { vmDouble } from '../support/vm-double.ts';

const FAST = { ROOM_RETRY_MS: '50', SANDBOX_STATE_CACHE_MS: '50', SANDBOX_LANDING_MS: '100' };

const NO_KEYS = {
  DOCKER_SANDBOX_URL: undefined,
  DOCKER_SANDBOX_TOKEN: undefined,
  SANDBOX_HOST_URL: undefined,
  SANDBOX_HOST_TOKEN: undefined,
  SANDBOX_HOST_DISK_KEY: undefined,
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
  await using server = await atBoat({ BOAT_SNAPSHOT: 'ours', BOAT_IDLE_MINUTES: '7' });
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
    await rig.run(id, 'go', rig.bash('cat kept'));
  });
  assert.match(rig.lastOutput(), /mine/);
  assert.match(lines, /Sandbox went back to its last save/);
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
  await using server = await atBoat({ BOAT_SILENT_MS: '300' });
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

  for (const { id } of [slept, fresh, other]) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done >> made')));
    assert.equal((await waits(rig, id)).workspace.wait?.for, 'answer');
  }

  await Bun.sleep(500);
  double.away = false;

  for (const { id, workspace } of [slept, fresh, other]) {
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.equal(await sandboxFile(workspace.id, 'made'), 'done\n');
  }
});

test('a chat gives up on a Boat that does not answer, and the time of the next begins when it is first', async () => {
  await using server = await atBoat({ BOAT_SILENT_MS: '1000' });
  const { rig, double } = server;
  const chats = [await asleep(rig, double), await asleep(rig, double)];
  double.away = true;

  const ended = await Promise.all(
    chats.map(async ({ id }) => {
      await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
      await rig.settled(id);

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
  assert.ok(Date.parse(wait.nextTryAt ?? '') > Date.now() + 1_000_000);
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

  rig.setIntercept((request) => {
    const at = stuck.findIndex(({ workspace }) => request.path.includes(`/${double.of(workspace.id)?.id}/`));

    return isStuck && request.path.endsWith('/sshkey') && answers[at] ? answers[at]() : double.intercept(request);
  });

  for (const { id } of stuck) {
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    assert.equal((await waits(rig, id)).workspace.wait?.for, 'answer');
  }

  // Each has been found again without a start, and still can't be used.
  await Bun.sleep(1000);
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
  const second = ask(mine);
  await Bun.sleep(100);

  // Boat has one machine, and then none again.
  rig.setIntercept(async (request) => {
    const answer = await double.intercept(request);
    if (request.path.endsWith('/resume') && answer?.ok) double.refuses = 'no_ready_machine';

    return answer;
  });
  double.refuses = '';
  await first;
  await Promise.race([second, Bun.sleep(3000).then(() => assert.fail('it still waits'))]);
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
  const { id } = await rig.begin();
  await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('true')));
  await waits(rig, id);
  await Bun.sleep(2500);
  const renewed = rig.requests('PATCH', new RegExp(`/${double.of(awake.workspace.id)?.id}$`)).length;
  assert.equal(renewed, 1, 'it is one outage');
  assert.ok(double.starts.length < 10, `${double.starts.length} starts were asked for`);
});

test('a sandbox that Boat still saves is asked for again only when it is saved', async () => {
  await using server = await atBoat();
  const { rig, double } = server;
  const { id, workspace } = await rig.create();
  double.sleep(workspace.id, 'archiving');
  setTimeout(() => double.sleep(workspace.id), 1500);
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal(double.starts.filter(({ call: how }) => how === 'resume').length, 2);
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

test('a chat that waits for Boat holds up none on our own server', async () => {
  const vm = vmDouble();
  await using server = await atBoat({ ...vm.settings, WORKSPACE_BACKEND: 'vm' });
  const { rig, double } = server;
  rig.setIntercept(async (request) => (await vm.intercept(request)) ?? double.intercept(request));
  const own = await rig.create();
  await rig.restart(undefined, { WORKSPACE_BACKEND: 'boat' });

  double.refuses = 'no_ready_machine';
  const waiting = await rig.begin();
  await rig.accepted(await rig.send(waiting.id, 'go', undefined, rig.bash('true')));
  await waits(rig, waiting.id);
  vm.sleep(own.workspace.id);
  await rig.run(own.id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  assert.equal((await rig.session(waiting.id)).workspace.state, 'waiting');
  await vm[Symbol.asyncDispose]();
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
    kept.push(rig.services().workspaces.keepAlive(id, workspace.id, 'active', () => isNeeded, signal));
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
  double.left = '"ip";r=599;t=60, "starts-hour";r=10;t=3600';
  const { id, workspace } = await rig.create();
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
  double.left = '"ip";r=599;t=60, "starts-minute";r=9;t=60';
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
  // So few of the minute say nothing of the hour.
  assert.equal((await refusal(await rig.api(`/v1/sessions/${id}/files`))).code, 'sandbox_no_starts');

  double.left = '"ip";r=599;t=60, "starts-minute";r=11;t=60';
  await rig.run(id, 'go', rig.bash('echo here'));
  assert.match(rig.lastOutput(), /here/);
  double.sleep(workspace.id);
  assert.equal((await rig.api(`/v1/sessions/${id}/files`)).status, 200);
});

test('a chat gives up on Boat after a time of its own, and the agent is told why', async () => {
  await using server = await atBoat({ BOAT_WAIT_MS: '1000', ROOM_WAIT_MS: '60000' });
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
  await Bun.sleep(300);
  assert.equal(early().length, 0, 'it has no machine yet');

  double.boot('provisioned');
  await waitFor(early, ({ length }) => length > 0);
  await Bun.sleep(600);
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

  // Both restarted, so nobody knows the headers. This forgets them as a new process would.
  rig.setIntercept(() => Response.json({}));
  await boat.delete({ ...double.settings, ...NO_KEYS }, box.id, AbortSignal.timeout(5000));
  rig.setIntercept(double.intercept);
  double.tunnels.clear();
  await rig.run(id, 'once more', rig.bash('true'));
  assert.match(headers(), /the-key/);
  assert.equal(double.starts.length, 1);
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
  await using server = await atBoat({ BOAT_IDLE_MINUTES: '15' });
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
  rig.store(id).saveRepos({ baseUrl: HELLO, repos: [] });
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
  await using server = await atBoat();
  const { rig, double } = server;
  const { id } = await working(server);
  double.left = '"starts-hour";r=10;t=1';
  const task = { task: 'Work', isolation: 'sandbox', wait: true };
  await rig.run(
    id,
    'Go',
    ['One', 'Two'].map((title) => call('delegate_task', { title, ...task })),
  );
  assert.equal(copiesOf(double).length, 1);
  assert.equal(double.boxes.size, 2);
  assert.equal((await rig.list()).sessions.length, 3);
  // The next test may have starts again.
  await Bun.sleep(1000);
});

for (const [cause, told, arrange] of [
  [
    'Boat has no machine',
    /the sandbox service can start none now/,
    (double) => void (double.refuses = 'no_ready_machine'),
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
  double.left = '"starts-hour";r=10;t=60';
  const wake = () => workspaces.binding(id, from.workspaceId, AbortSignal.timeout(20_000));
  double.sleep(sandbox);
  await wake();
  assert.equal(await copy(), 'no_starts');
  assert.equal(double.boxes.size, 1);
  // Nothing was asked for, so that is certain also when the delete gets no answer.
  double.away = true;
  assert.equal(await copy(), 'no_starts');
  // The next test has starts again.
  double.away = false;
  double.left = '"starts-hour";r=50;t=60';
  double.sleep(sandbox);
  await wake();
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
