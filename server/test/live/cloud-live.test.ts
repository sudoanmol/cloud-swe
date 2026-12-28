import assert from 'node:assert/strict';
import test, { after } from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { commandPrefix, supervisorCommand } from '../../src/commands/supervisor.ts';
import { ask, boatApi } from '../../src/sandboxes/boat.ts';
import {
  copyWorkspace,
  deleteCopy,
  deleteWorkspace,
  inspectWorkspace,
  openSandbox,
  renewWorkspace,
  resumeWorkspace,
  type Sandbox,
  sleepWorkspace,
  tidyCopies,
  waitForWorkspace,
} from '../../src/sandboxes/index.ts';
import { instaboxApi } from '../../src/sandboxes/instabox.ts';
import { SessionCreation } from '../../src/sandboxes/store.ts';
import { createSession, getSession, gitServer, send, settled } from '../support/git-env.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, model, waitFor } from '../support/rig.ts';
import {
  checkDeleteGone,
  checkSandboxAdapter,
  checkSandboxListing,
  provisionWorkspace,
  run,
} from '../support/sandbox-live.ts';
import { realFetch } from '../support/server.ts';

// Runs beside the service that holds the tunnels, against the provider whose key it gets:
//   BOAT_API_KEY=… bun test --timeout 300000 ./test/live/cloud-live.test.ts
// It takes six starts at Boat, which must see that service at the same address. At InstaBox, a plan with one machine at a
// time (the free one) skips the copies.
const { BOAT_API_KEY, INSTABOX_API_KEY, TUNNELS_SOCKET = '/run/cloud-swe-tunnels/api.sock' } = process.env;
const { BOAT_SNAPSHOT = 'cloud-swe', INSTABOX_SNAPSHOT = 'cloud-swe' } = process.env;
const provider = INSTABOX_API_KEY ? 'instabox' : 'boat';
const cloud = { boat: boatApi, instabox: instaboxApi }[provider];
const hasNoKey = !BOAT_API_KEY && !INSTABOX_API_KEY;

const env = {
  DOCKER_SANDBOX_URL: undefined,
  DOCKER_SANDBOX_TOKEN: undefined,
  BOAT_API_KEY,
  BOAT_SNAPSHOT,
  INSTABOX_API_KEY,
  INSTABOX_SNAPSHOT,
  SANDBOX_IDLE_MINUTES: 15,
  TUNNELS_SOCKET,
  SANDBOX_LOOK_MS: 2000,
};

const signal = (seconds = 20) => AbortSignal.timeout(seconds * 1000);
const made: string[] = [];
const installations: string[] = [];
const copies: ReturnType<typeof newCreation>['workspaceId'][] = [];

const newCreation = () =>
  SessionCreation.parse({
    request: { operationId: crypto.randomUUID() },
    model: { ...model, effort: 'high' },
    sessionId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });

/** The saves at Boat that copies left. */
const namesOf = async (installationId: string): Promise<unknown[]> =>
  provider === 'boat'
    ? Object(await ask(env, 'GET', `/saved-snapshots?namePrefix=cloud-swe-copy-${installationId}`, signal())).snapshots
    : [];

after(async () => {
  // By the ID it was made for: one that timed out never said its own.
  for (const id of copies) await run(deleteCopy(env, { provider, id }));
  for (const sandboxId of made) await run(deleteWorkspace(env, { provider, sandboxId }));

  // One whose save still goes on is deleted once that is done, and this process must live until then.
  for (const id of installations) {
    await run(tidyCopies(env, provider, id));
    // oxlint-disable-next-line tests/no-polling-loop -- waits for Boat's live API to finish deleting snapshots in teardown.
    while ((await namesOf(id)).length > 0) await Bun.sleep(1000);
  }
});

/** What a short command prints. Fails when the command does. */
async function sh(sandbox: Sandbox, command: string, seconds = 60) {
  const { exitCode, stdout } = await sandbox.exec(`exec 2>&1; set -e\n${command}`, seconds * 1000);
  assert.equal(exitCode, 0, `${command}\n${stdout}`);

  return stdout.trim();
}

/** Whether a sandbox and its copy can't be there at once. */
const hasRoomForOne = async () => (await cloud.left(env, signal())).sandboxes < 2;

const hostKeys = new Set<string>();

/** Two sandboxes with one host key could pass for each other. A snapshot or a fork must not bring the key along. */
async function checkHostKey(sandbox: Sandbox) {
  const key = await sh(sandbox, 'cat /etc/ssh/ssh_host_ed25519_key.pub');
  assert.ok(!hostKeys.has(key), 'another sandbox has this host key');
  hostKeys.add(key);
}

const ECHO = 'postman-echo.com';
const asked = `curl -sS --max-time 20 https://${ECHO}/headers`;

test('a sandbox works, sleeps, wakes with its files and headers, and is deleted', { skip: hasNoKey }, async () => {
  const installationId = crypto.randomUUID();

  const creation = newCreation();

  const times: string[] = [];
  let since = performance.now();

  const took = (what: string) => {
    times.push(`${what} ${Math.round(performance.now() - since)} ms`);
    since = performance.now();
  };

  const { sandboxId } = await run(provisionWorkspace(env, provider, creation, installationId));
  made.push(sandboxId);
  const place = { provider, sandboxId } as const;
  took('asked');
  assert.equal(await run(waitForWorkspace(env, place)), 'running');
  took('open');
  const sandbox = openSandbox(env, { id: creation.workspaceId, ...place });
  assert.equal(await sh(sandbox, 'id -un'), 'user');
  took('first command');
  assert.match(await sh(sandbox, 'bun --version; uv --version'), /^\d[\d.]+\nuv \d/);
  assert.equal(
    (await run(provisionWorkspace(env, provider, creation, installationId))).sandboxId,
    sandboxId,
    'it is found again',
  );
  await checkSandboxListing(env, provider, installationId, sandboxId);
  await checkSandboxAdapter(sandbox);

  // The key is made up. It reaches the host, and nothing in the sandbox has it.
  await sandbox.setHeaders({ [ECHO]: { 'x-made-up': 'made-up-value' } });
  assert.match(await sh(sandbox, asked), /made-up-value/);
  assert.match(
    await sh(sandbox, `docker run --rm curlimages/curl:8.11.1 -sS --max-time 20 https://${ECHO}/headers`, 90),
    /made-up-value/,
  );
  assert.equal(
    await sh(sandbox, 'sudo grep -rls made-up-value /etc /run /var/lib/cswe ~ /proc/[0-9]*/environ || true'),
    '',
  );
  await sh(sandbox, `agent-browser open https://${ECHO}/headers`, 90);
  assert.match(await sh(sandbox, 'agent-browser get text body'), /made-up-value/);

  await sh(sandbox, 'echo kept > kept; echo browser > /opt/playwright/kept');
  await run(renewWorkspace(env, place, 600));
  since = performance.now();
  await run(sleepWorkspace(env, place));
  took('sleep asked');
  assert.equal(await run(inspectWorkspace(env, place)), 'stopped');
  await assert.rejects(sandbox.info('.', signal()), 'reading it neither works nor wakes it');

  // The provider may refuse until the sandbox is saved, and the wake asks again by itself.
  since = performance.now();
  await run(resumeWorkspace(env, place, 600));
  took('wake asked');
  assert.equal(await run(waitForWorkspace(env, place)), 'running');
  took('open');
  assert.equal(await sh(sandbox, 'cat kept /opt/playwright/kept'), 'kept\nbrowser');
  took('first command');
  assert.match(await sh(sandbox, asked), /made-up-value/);
  await sandbox.setHeaders({});
  assert.doesNotMatch(await sh(sandbox, asked), /made-up-value/);

  // It needs all the memory and the swap. The command itself ends well: only the kernel knows what became of its child.
  const identity = { workspaceId: creation.workspaceId, operationId: creation.request.operationId };
  const eats = { command: 'tail /dev/zero; echo went on', cwd: await sh(sandbox, 'pwd'), timeoutSeconds: 200 };
  since = performance.now();
  await sh(sandbox, supervisorCommand(sandbox, identity, eats), 220);
  took('out of memory');
  const said = await sh(sandbox, `cat ${commandPrefix(sandbox, identity)}.log`);
  assert.match(said, /went on\n[^]*ran out of memory/);

  await run(deleteWorkspace(env, place));
  await checkDeleteGone(env, place);
  console.log(times.join('; '));
});

/** What differs between the files in ~/work of a copy and of its parent. A copy may have a new time for some. */
async function difference(parent: Sandbox, child: Sandbox) {
  const lines = async (sandbox: Sandbox) => {
    // Without Git's own files: Boat reads a repository now and then, and Git writes its index anew.
    const files = "find . -name .git -prune -o -printf '%P %y %m %u %l\\n'";
    const sums = 'find . -name .git -prune -o -type f -print0 | sudo xargs -0 sha256sum';

    return new Set((await sh(sandbox, `cd work && ${files} && ${sums}`)).split('\n'));
  };

  const [had, has] = [await lines(parent), await lines(child)];

  return { missing: [...had.difference(has)], added: [...has.difference(had)] };
}

test('a copy has every file of its parent as it is now, and none of its containers', { skip: hasNoKey }, async (t) => {
  if (await hasRoomForOne()) return t.skip('the plan allows one at a time');
  const installationId = crypto.randomUUID();
  installations.push(installationId);
  const creation = newCreation();
  const { sandboxId: from } = await run(provisionWorkspace(env, provider, creation, installationId));
  made.push(from);
  assert.equal(await run(waitForWorkspace(env, { provider, sandboxId: from })), 'running');
  const parent = openSandbox(env, { id: creation.workspaceId, provider, sandboxId: from });
  await sh(
    parent,
    `mkdir -p work/repo && cd work/repo && git init -q && git config user.name A && git config user.email a@example.test
    echo one > file && git add . && git commit -qm one && echo loose > untracked && echo made-up > ~/.npmrc
    mkdir node_modules && cd node_modules && for i in $(seq 200); do mkdir $i; for j in $(seq 50); do echo $i $j > $i/$j; done; done
    head -c 90000000 /dev/urandom > large; sudo touch root && sudo chmod 600 root; (sleep 300 >/dev/null 2>&1 &)
    echo tool | sudo tee /usr/local/share/tool; mkdir -p ~/.cloud-swe; echo made-up > ~/.cloud-swe/env.json; echo x > /var/lib/cswe/commands/x`,
  );
  const writes = "sh -c 'while :; do hostname >> /data/who; sleep 0.2; done'";
  await sh(
    parent,
    `docker volume create kept; docker network create plain; docker run -d --name plain -v kept:/data busybox:1.36 ${writes}
    docker run -d --rm --name passing -v kept:/data busybox:1.36 ${writes}
    docker run -d --name always --restart always -v kept:/data busybox:1.36 ${writes}; docker create --name idle busybox:1.36 true`,
    90,
  );

  const { workspaceId: to, sessionId: chat } = newCreation();
  copies.push(to);
  await sh(parent, 'echo last > work/last');
  const since = performance.now();
  const copied = await run(
    copyWorkspace(env, { provider, sandboxId: from }, { to, chat, installationId }, signal(200)),
  );
  console.log(`copied in ${Math.round(performance.now() - since)} ms`);
  assert.deepEqual(await namesOf(installationId), []);
  const child = openSandbox(env, { id: to, provider, sandboxId: copied });
  await checkHostKey(parent);
  await checkHostKey(child);
  assert.deepEqual(await difference(parent, child), { missing: [], added: [] });
  assert.equal(
    await sh(
      child,
      'cd work/repo && git log --format=%s && git status --short | sort && cat ~/.npmrc /usr/local/share/tool',
    ),
    'one\n?? node_modules/\n?? untracked\nmade-up\ntool',
  );
  assert.equal(
    await sh(child, 'pgrep -x sleep || true; ls /var/lib/cswe/commands ~/.cloud-swe; ls /run | grep cswe-no || true'),
    `${await sh(child, 'echo ~')}/.cloud-swe:\n\n/var/lib/cswe/commands:`,
  );
  // Each container wrote its own ID into the volume, all the time.
  const who = 'docker run --rm -v kept:/data busybox:1.36 sort -u /data/who';
  assert.equal(await sh(child, 'docker ps -aq; docker volume ls -q'), 'kept');
  assert.equal((await sh(child, who)).split('\n').length, 3);
  assert.equal(await sh(parent, 'docker ps -q | wc -l'), '3');

  await run(deleteCopy(env, { provider, id: to }));
  assert.equal(await run(inspectWorkspace(env, { provider, sandboxId: copied })), 'deleted');
});

const HELLO = 'https://github.com/octo/hello';

test("a subagent's commits go from its sandbox to its parent's, before its report", { skip: hasNoKey }, async (t) => {
  if (await hasRoomForOne()) return t.skip('the plan allows one at a time');
  const calls: Call[][] = [];
  const bodies: string[] = [];
  // GitHub answers that the App is installed nowhere.
  const noGitHub = { appSettings: {}, handle: async () => Response.json([]) };
  const settings = {
    WORKSPACE_BACKEND: provider,
    ...(BOAT_API_KEY && { BOAT_API_KEY }),
    ...(INSTABOX_API_KEY && { INSTABOX_API_KEY }),
    BOAT_SNAPSHOT,
    INSTABOX_SNAPSHOT,
    SANDBOX_IDLE_MINUTES: '15',
    TUNNELS_SOCKET,
  };
  await using server = await gitServer(noGitHub, calls, bodies, settings);
  const { api } = server;

  // The service that holds the tunnels is behind a socket, which a `Request` can't say.
  const answered = globalThis.fetch;
  const past = (input: string | URL | Request, init?: BunFetchRequestInit) =>
    (init?.unix ? realFetch : answered)(input, init);
  globalThis.fetch = Object.assign(past, { preconnect: answered.preconnect });

  /** Runs one call in a chat, and returns what the agent got back. */
  const use = async (to: string, name: string, args: Call['arguments']) => {
    const asked = { ...call(name, args), id: crypto.randomUUID() };
    calls.push([asked]);
    await send(api, to, 'Go');
    await settled(api, to, 240_000);
    const result = bodies.flatMap((body) => toolResults(body)).find(({ callId }) => callId === asked.id);
    assert.ok(result && !result.isError, result?.output);

    return result.output.trim();
  };

  const parent = await createSession(api);
  copies.push(parent.workspace.id);
  await use(parent.id, 'bash', {
    command: `git init -q -b main hello && cd hello && git config user.name A && git config user.email a@example.test
        echo one > file && git add . && git commit -qm first && echo draft > untracked`,
  });
  server.store(parent.id).saveRepos({ baseUrl: HELLO, repos: [{ url: HELLO, path: 'hello' }] });

  const said = await use(parent.id, 'delegate_task', {
    title: 'Fix it',
    task: 'Work',
    isolation: 'sandbox',
    wait: true,
  });
  assert.match(said, /It committed nothing new/);
  const { sessions } = ListSessionsResponse.parse(await (await api('/v1/sessions')).json());
  const child = sessions.find(({ title }) => title === 'Fix it');
  assert.ok(child);
  copies.push((await getSession(api, child.id)).workspace.id);

  await use(child.id, 'bash', {
    command: 'cd hello && echo two > file && git commit -qam fixed && echo more > loose',
  });
  const since = performance.now();
  await use(parent.id, 'thread_send', { session: child.id, message: 'Report again' });
  const report = await waitFor(
    () => bodies.join('\n').match(/What it committed is on the branch `(subagent\/[\w-]+)`/) ?? undefined,
    undefined,
    120_000,
  );
  console.log(`brought in ${Math.round(performance.now() - since)} ms`);
  await settled(api, parent.id, 60_000);
  assert.match(bodies.at(-1) ?? '', /did not commit[^]*loose/);
  assert.equal(
    await use(parent.id, 'bash', { command: `cd hello && git log -1 --format=%s ${report[1]} && cat file && ls` }),
    'fixed\none\nfile\nuntracked',
  );
});
