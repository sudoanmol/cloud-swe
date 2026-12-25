import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import test, { after, afterEach, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { supervisorCommand } from '../../src/commands/supervisor.ts';
import {
  deleteWorkspace,
  inspectWorkspace,
  openSandbox,
  provisionWorkspace,
  renewWorkspace,
  resumeWorkspace,
  type Sandbox,
  waitForWorkspace,
} from '../../src/sandboxes/index.ts';
import { SessionCreation } from '../../src/sandboxes/store.ts';
import { vm } from '../../src/sandboxes/vm.ts';
import { model, waitFor } from '../support/rig.ts';
import {
  checkDeleteGone,
  checkDeletePaused,
  checkSandboxAdapter,
  checkSandboxListing,
  commandExited,
  newCommand,
  run,
} from '../support/sandbox-live.ts';
import { env, host, live, pause, stateOf, takeTurns } from '../support/vm-live.ts';

const signal = () => AbortSignal.timeout(20_000);

const newCreation = () =>
  SessionCreation.parse({
    request: { operationId: crypto.randomUUID() },
    template: 'cloud-swe',
    model: { ...model, effort: 'high' },
    sessionId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });

await takeTurns();
const made: string[] = [];

/** A running sandbox, deleted when its test ends: the server has room for a few new ones at a time. */
async function create(installationId: string = crypto.randomUUID()) {
  const creation = newCreation();
  made.push(creation.workspaceId);
  const { sandboxId } = await run(provisionWorkspace(env, 'vm', creation, installationId));
  assert.equal(await run(waitForWorkspace(env, { provider: 'vm', sandboxId })), 'running');

  return { creation, sandboxId, sandbox: openSandbox(env, { id: creation.workspaceId, provider: 'vm', sandboxId }) };
}

/** What a short command prints. Fails when the command does. */
async function sh(sandbox: Sandbox, command: string, seconds = 60) {
  const { exitCode, stdout } = await sandbox.exec(`exec 2>&1; set -e\n${command}`, seconds * 1000);
  assert.equal(exitCode, 0, `${command}\n${stdout}`);

  return stdout.trim();
}

let sandbox: Sandbox;

before(async () => {
  if (live) ({ sandbox } = await create());
});

/** Deletes all but the first few. */
async function deleteMade(keep: number) {
  for (const id of made.splice(keep)) await run(deleteWorkspace(env, { provider: 'vm', sandboxId: id }));
}

afterEach(() => deleteMade(1));
after(() => deleteMade(0));

test('the VM adapter passes the shared checks', { skip: !live, timeout: 300_000 }, async () => {
  const installationId = crypto.randomUUID();
  const { creation, sandboxId, sandbox: own } = await create(installationId);

  assert.equal(
    (await run(provisionWorkspace(env, 'vm', creation, installationId))).sandboxId,
    sandboxId,
    'a lost create is recovered',
  );
  await checkSandboxListing(env, 'vm', installationId, sandboxId);
  await checkSandboxAdapter(own);
  assert.equal((await own.info('.', signal())).path, '/home/user', 'commands and files run as the unprivileged user');

  await run(deleteWorkspace(env, { provider: 'vm', sandboxId }));
  await checkDeleteGone(env, { provider: 'vm', sandboxId });
  await assert.rejects(run(resumeWorkspace(env, { provider: 'vm', sandboxId }, 300)), { reason: 'expired' });
  await assert.rejects(own.readText('/tmp/anything', signal()), { code: 'not_found' });
  // A create that arrives after its delete, as a late one can, makes nothing.
  await assert.rejects(run(provisionWorkspace(env, 'vm', creation, installationId)), { reason: 'refused' });
});

test('the image has the tools and the kernel sessions need', { skip: !live, timeout: 300_000 }, async () => {
  const versions = await sh(
    sandbox,
    'node --version; pnpm --version; python3 --version; git --version; gh --version | head -1; rg --version | head -1; jq --version; sudo -n id -un',
  );

  assert.match(versions, /^v24\.[^]*\nroot$/);
  assert.equal(await sh(sandbox, 'lsmod | grep -c -E "^(vmgenid|vmw_vsock_virtio_transport) "'), '2');

  const container = `
    cd "$(mktemp -d)"
    printf 'FROM busybox\\nRUN echo built > /made\\nCMD cat /made\\n' > Dockerfile
    docker build -q -t made . > /dev/null
    docker run --rm made`;

  assert.equal(await sh(sandbox, container, 240), 'built');
});

test('agent-browser keeps its page between commands', { skip: !live, timeout: 300_000 }, async () => {
  await sh(sandbox, `agent-browser open 'data:text/html,<title>Check</title><p id=p>read the page</p>'`, 120);
  assert.equal(await sh(sandbox, `agent-browser get text '#p'`), 'read the page');
  await sh(sandbox, 'agent-browser screenshot /tmp/shot.png');
  assert.equal(Buffer.from(await sandbox.readBytes('/tmp/shot.png', signal())).toString('latin1', 1, 4), 'PNG');
  await sh(sandbox, 'agent-browser close');
});

test('a command and a browser go on after a sleep', { skip: !live, timeout: 300_000 }, async () => {
  const { sandboxId, sandbox: own } = await create();
  await sh(own, `agent-browser open 'data:text/html,<title>Check</title><p id=p>before</p>'`, 120);
  await sh(own, `agent-browser eval "document.getElementById('p').textContent = 'changed'"`);
  const ticking = newCommand(own);

  await own.dispatch(
    supervisorCommand(own, ticking, {
      command: 'for i in $(seq 20); do echo $i >> ticks; sleep 0.5; done; printf "$(id -un)"',
      timeoutSeconds: 60,
      cwd: '/home/user',
    }),
    signal(),
  );

  for (let round = 0; round < 2; round++) {
    assert.equal((await pause(sandboxId)).state, 'stopped');
    assert.equal(await run(inspectWorkspace(env, { provider: 'vm', sandboxId })), 'stopped');
    await assert.rejects(own.info('.', signal()), 'reading it neither works nor wakes it');
    await assert.rejects(run(renewWorkspace(env, { provider: 'vm', sandboxId }, 300)));
    assert.equal(
      await run(inspectWorkspace(env, { provider: 'vm', sandboxId })),
      'stopped',
      'a failed renewal is not a deletion',
    );
    await run(resumeWorkspace(env, { provider: 'vm', sandboxId }, 300));
    assert.equal(await run(inspectWorkspace(env, { provider: 'vm', sandboxId })), 'running');
  }

  const done = await commandExited(own, ticking);
  assert.equal(done.output, 'user');
  assert.equal(await sh(own, 'cat ticks | tr "\\n" " "'), Array.from({ length: 20 }, (_, i) => i + 1).join(' '));
  assert.equal(await sh(own, `agent-browser get text '#p'`), 'changed', 'the page is the one opened before the sleep');
  assert.ok(Math.abs(Number(await sh(own, 'date +%s%3N')) - Date.now()) < 1000, 'the clock is right');
});

test('a sandbox sleeps when its work and its idle time are over', { skip: !live, timeout: 300_000 }, async () => {
  const { sandboxId } = await create();
  // The working mark outlives any idle time.
  await run(resumeWorkspace(env, { provider: 'vm', sandboxId }, 12));
  await run(renewWorkspace(env, { provider: 'vm', sandboxId }, 1));
  await delay(8000);
  assert.equal(await stateOf(sandboxId), 'running', 'a renewal never ends the working mark');
  await waitFor(
    () => stateOf(sandboxId),
    (state) => state === 'stopped',
    90_000,
  );
  await checkDeletePaused(env, { provider: 'vm', sandboxId });
});

test('a copy has every file as it is and nothing of what runs', { skip: !live, timeout: 300_000 }, async () => {
  const { sandboxId: from, sandbox: parent } = await create();
  const counting = 'for i in $(seq 1000); do echo $i >> ~/count; sleep 0.1; done';

  await sh(
    parent,
    `set -e
    mkdir -p repo/node_modules .cloud-swe && echo '{}' > .cloud-swe/env.json
    cd repo && git init -q -b main && git config user.name Test && git config user.email test@example.com
    echo node_modules > .gitignore && echo one > file && echo package > node_modules/package
    git add . && git commit -qm one
    git checkout -qb other && echo other > file && git commit -qam other
    git checkout -q main && echo two > file && git commit -qam two
    git rebase other || true
    echo loose > untracked && touch .git/index.lock
    cd ~ && printf 'FROM alpine:3.22\\nRUN echo built > /built\\n' | docker build -qt kept -
    docker run -d --restart always -v data:/data kept sh -c 'echo started >> /data/starts; sleep 1000'`,
    240,
  );
  const ticking = newCommand(parent);
  await parent.dispatch(
    supervisorCommand(parent, ticking, { command: counting, timeoutSeconds: 200, cwd: '/home/user' }),
    signal(),
  );
  await waitFor(
    () => parent.exec('ls count', 5000),
    ({ exitCode }) => exitCode === 0,
    20_000,
  );

  const { workspaceId: to, sessionId: chat } = newCreation();
  made.push(to);
  const request = { from, to, installationId: crypto.randomUUID(), chat };
  await vm.copy?.(env, request, AbortSignal.timeout(60_000));
  const child = openSandbox(env, { id: to, provider: 'vm', sandboxId: to });

  const count = await sh(child, 'tail -1 count');
  await delay(1000);
  assert.equal(await sh(child, 'tail -1 count'), count, 'the command stayed behind');
  assert.equal(await sh(child, 'find /tmp .cloud-swe -maxdepth 1 -name "cloud-swe-*" -o -name env.json'), '');
  // In the middle of a rebase, with its lock.
  const repo = 'cd repo && git status --ignored && cat file untracked node_modules/package && ls .git/index.lock';
  assert.match(await sh(child, repo), /rebas/);
  assert.equal(await sh(child, repo), await sh(parent, repo));
  // The first use starts Docker, which starts the containers it knows again.
  assert.equal(await sh(child, 'docker ps -aq; sleep 3; docker ps -aq; docker run --rm kept cat /built', 60), 'built');
  assert.equal(
    await sh(child, 'docker run --rm -v data:/data kept cat /data/starts', 60),
    'started',
    'it never ran here',
  );
  assert.equal(
    await sh(child, `sudo ctr -n moby containers ls -q; sudo ctr -n moby snapshots ls | awk '$3 == "Active"'`),
    '',
  );

  // The parent goes on, both have an address of their own, and neither sees a change of the other.
  assert.ok(Number(await sh(parent, 'tail -1 count')) > Number(count));
  assert.notEqual(await sh(child, 'hostname -I'), await sh(parent, 'hostname -I'));
  await sh(child, 'echo child > only-here');
  await assert.rejects(parent.readText('only-here', signal()), { code: 'not_found' });

  // It stays what it is after a sleep, and a sleeping one can't be copied.
  await pause(to);
  await assert.rejects(async () => vm.copy?.(env, { ...request, from: to, to: newCreation().workspaceId }, signal()), {
    reason: 'refused',
  });
  await run(resumeWorkspace(env, { provider: 'vm', sandboxId: to }, 300));
  assert.equal(await sh(child, 'cat only-here'), 'child');
});

/** The address of a port in a sandbox, and what a WebSocket to it says. */
function portOf(sandboxId: string, port: number) {
  const base = new URL(`/v1/sandboxes/${sandboxId}/ports/${port}/`, env.SANDBOX_HOST_URL);
  const headers = { Authorization: `Bearer ${env.SANDBOX_HOST_TOKEN}` };

  return {
    get: (path: string) => fetch(new URL(path, base), { headers }),
    connect(path: string, protocol?: string) {
      const url = new URL(path, base);
      url.protocol = url.protocol.replace('http', 'ws');
      const socket = new WebSocket(url, { headers, ...(protocol && { protocols: [protocol] }) });
      const heard: { type?: string; [field: string]: unknown }[] = [];
      socket.addEventListener('message', ({ data }) => heard.push(JSON.parse(String(data))));

      return {
        socket,
        opened: once(socket, 'open', { signal: signal() }),
        next: (type: string) => waitFor(async () => heard.find((message) => message.type === type), Boolean, 20_000),
      };
    },
  };
}

test('a development server answers over a port, with live reload', { skip: !live, timeout: 300_000 }, async () => {
  const { sandboxId, sandbox: own } = await create();
  await sh(
    own,
    `mkdir app && cd app && echo '{"type":"module"}' > package.json && npm install --no-audit --no-fund vite@8 &&
    echo '<script type="module" src="/main.js"></script>' > index.html && echo 'console.log(1)' > main.js &&
    (nohup npx vite --host 127.0.0.1 --port 5173 >vite.log 2>&1 &)`,
    120,
  );
  const vite = portOf(sandboxId, 5173);
  await waitFor(
    async () => (await vite.get('')).status,
    (status) => status === 200,
    30_000,
  );
  assert.match(await (await vite.get('main.js')).text(), /^console\.log\(1\)\n/);
  assert.equal((await portOf(sandboxId, 5174).get('')).status, 404, 'nothing listens there');

  const token = /wsToken = "([^"]+)"/.exec(await (await vite.get('@vite/client')).text())?.[1];
  const reload = vite.connect(`?token=${token}`, 'vite-hmr');
  await reload.opened;
  await reload.next('connected');
  await sh(own, `echo 'console.log(2)' > app/main.js`);
  await reload.next('full-reload');
  reload.socket.close();
});

test("agent-browser's live stream works both ways over a port", { skip: !live, timeout: 120_000 }, async () => {
  const { sandboxId, sandbox: own } = await create();
  const page = `<button style="position:fixed;inset:0;width:100%" onclick="document.title='clicked'">Click</button>`;
  await own.write('page.html', page, signal());
  await sh(
    own,
    'agent-browser open file:///home/user/page.html && agent-browser stream disable; agent-browser stream enable --port 9223',
    60,
  );

  const stream = portOf(sandboxId, 9223).connect('');
  await stream.opened;
  const frame = await stream.next('frame');
  assert.ok(Buffer.from(String(frame?.data), 'base64').byteLength > 1000, 'a picture of the page');

  for (const eventType of ['mousePressed', 'mouseReleased'])
    stream.socket.send(
      JSON.stringify({ type: 'input_mouse', eventType, x: 200, y: 200, button: 'left', clickCount: 1 }),
    );
  await waitFor(
    () => sh(own, 'agent-browser get title'),
    (title) => title === 'clicked',
    20_000,
  );
  stream.socket.close();
});

test('freed disk space goes back to the server', { skip: !live, timeout: 300_000 }, async () => {
  const free = async () => (await host<{ diskFree: number }>('GET', '/health')).diskFree / 1e6;

  const start = await free();
  await sh(sandbox, 'head -c 2G /dev/urandom > big && sync', 120);
  const full = await free();
  assert.ok(start - full > 1900, `2 GB took ${start - full} MB`);
  await sh(sandbox, 'rm big && sync && sleep 5 && sudo fstrim /');
  const freed = (await free()) - full;
  assert.ok(freed > 1900, `deleting 2 GB gave back ${freed} MB`);
});

test('a sandbox reaches the public internet and nothing else', { skip: !live, timeout: 300_000 }, async () => {
  const { sandbox: other } = await create();
  const address = `ip -4 -o addr show eth0 | awk '{ split($4, a, "/"); print a[1] }'`;
  const [mine, theirs] = [await sh(sandbox, address), await sh(other, address)];
  const gateway = await sh(sandbox, `ip route | awk '/default/ { print $3 }'`);
  const { address: tailnet } = await lookup(new URL(env.SANDBOX_HOST_URL ?? '').hostname, 4);

  assert.equal(await sh(sandbox, `curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.com`), '200');
  const outside = await sh(sandbox, 'curl -sS -m 10 https://api.ipify.org');

  const listener = `
    import socket, sys, threading
    def serve(kind):
        s = socket.socket(socket.AF_INET, kind); s.bind(("0.0.0.0", 9000))
        if kind == socket.SOCK_STREAM: s.listen()
        while True:
            open("/tmp/heard", "a").write((str(s.accept()[1]) if kind == socket.SOCK_STREAM else str(s.recvfrom(99))) + "\\n")
    threading.Thread(target=serve, args=(socket.SOCK_STREAM,)).start()
    serve(socket.SOCK_DGRAM)`.replaceAll('\n    ', '\n');

  await other.write('/tmp/listen.py', listener, signal());
  await sh(
    other,
    'nohup python3 /tmp/listen.py > /dev/null & sleep 5; echo > /dev/tcp/127.0.0.1/9000; echo > /dev/udp/127.0.0.1/9000; sleep 1',
  );
  assert.equal(await sh(other, 'grep -c 127.0.0.1 /tmp/heard'), '2', 'the listener hears both kinds from its own VM');

  const reach = (host: string, port: number) =>
    sandbox.exec(`timeout 3 bash -c 'echo > /dev/tcp/${host}/${port}'; echo $?`, 10_000);

  const targets: [string, number][] = [
    [theirs, 9000],
    [gateway, 22],
    [gateway, 7070],
    [outside, 22],
    [outside, 7070],
    [tailnet, 22],
    [tailnet, 7070],
    ['100.100.100.100', 80],
    ['169.254.169.254', 80],
    ['169.254.42.42', 80],
    ['192.168.1.1', 80],
    ['172.17.0.2', 80],
  ];

  for (const [host, port] of targets)
    assert.notEqual((await reach(host, port)).stdout.trim(), '0', `${host}:${port} can be reached`);

  await sh(sandbox, `echo > /dev/udp/${theirs}/9000`);
  // With the other's address as its own, and answers to it would go to the other.
  await sh(sandbox, `sudo ip addr add ${theirs}/32 dev eth0`);
  const spoofed = await sandbox.exec(`curl -s -m 5 --interface ${theirs} https://example.com`, 10_000);
  await sh(sandbox, `sudo ip addr del ${theirs}/32 dev eth0`);
  assert.notEqual(spoofed.exitCode, 0, 'a packet with another address goes out');
  assert.equal(await sh(other, `grep -c ${mine.replaceAll('.', '\\.')} /tmp/heard || true`), '0');

  // UDP goes nowhere, so browsers use HTTPS: a public time server doesn't answer.
  const time = await sandbox.exec(
    `python3 -c 'import socket; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3); s.sendto(b"\\x1b" + 47 * b"\\0", ("time.cloudflare.com", 123)); s.recvfrom(99)'`,
    10_000,
  );

  assert.notEqual(time.exitCode, 0, 'UDP gets out');

  // A name that points inside gets no answer, and a browser gets none of the records that hide a host's name.
  await sh(sandbox, 'sudo apt-get update -qq && sudo apt-get install -y -qq bind9-dnsutils > /dev/null', 120);
  assert.equal(await sh(sandbox, 'dig +short localtest.me A @1.1.1.1'), '');
  assert.equal(
    await sh(sandbox, 'dig +short cloudflare.com HTTPS @8.8.8.8; dig +tcp +short cloudflare.com TYPE65 @8.8.8.8'),
    '',
  );
  assert.notEqual(await sh(sandbox, 'dig +short cloudflare.com A @8.8.8.8'), '');
});
