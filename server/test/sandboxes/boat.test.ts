import assert from 'node:assert/strict';
import test from 'node:test';

import { setNetworkSecret } from '../../src/environments/environments.ts';
import { boat } from '../../src/sandboxes/boat.ts';
import { installationId, readWorkspace, sessionCreation } from '../../src/sandboxes/store.ts';
import { boatDouble } from '../support/boat-double.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { printed, waitFor } from '../support/rig.ts';
import { sandboxFile } from '../support/sandbox-reader.ts';

const FAST = { ROOM_RETRY_MS: '50', SANDBOX_STATE_CACHE_MS: '50', SANDBOX_LANDING_MS: '100' };

const NO_KEYS = {
  E2B_API_KEY: undefined,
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
  assert.equal(made?.once, workspace.id);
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

test('a chat waits while Boat has no machine, and asks with the same key', async () => {
  await using server = await atBoat();
  const { rig, double } = server;

  for (const code of ['no_ready_machine', 'member_limit_reached', 'IP_RATE_LIMIT_EXCEEDED', 'sandbox_resuming']) {
    double.starts.length = 0;
    double.refuses = code;
    const { id, workspace } = await rig.begin();
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo done > made')));
    await waitFor(
      () => rig.session(id),
      (session) => session.workspace.state === 'waiting',
    );
    double.refuses = '';
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    assert.equal(await sandboxFile(workspace.id, 'made'), 'done\n');
    assert.deepEqual(new Set(double.starts.map(({ once }) => once)), new Set([workspace.id]));

    double.sleep(workspace.id);
    double.refuses = code;
    await rig.accepted(await rig.send(id, 'go', undefined, rig.bash('echo again > made')));
    await waitFor(
      () => rig.session(id),
      (session) => session.workspace.state === 'waiting',
    );
    double.refuses = '';
    await rig.settled(id);
    assert.equal(await sandboxFile(workspace.id, 'made'), 'again\n');
  }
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
  const listed = await boat.list(env, installationId(rig.services().db), AbortSignal.timeout(5000));
  assert.deepEqual(
    listed.map(({ sandboxId }) => sandboxId).toSorted(),
    chats.map(({ workspace }) => double.of(workspace.id)?.id).toSorted(),
  );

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
