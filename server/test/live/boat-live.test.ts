import assert from 'node:assert/strict';
import test, { after } from 'node:test';

import { commandPrefix, supervisorCommand } from '../../src/commands/supervisor.ts';
import {
  deleteWorkspace,
  inspectWorkspace,
  openSandbox,
  renewWorkspace,
  resumeWorkspace,
  type Sandbox,
  sleepWorkspace,
  waitForWorkspace,
} from '../../src/sandboxes/index.ts';
import { SessionCreation } from '../../src/sandboxes/store.ts';
import { model } from '../support/rig.ts';
import {
  checkDeleteGone,
  checkSandboxAdapter,
  checkSandboxListing,
  provisionWorkspace,
  run,
} from '../support/sandbox-live.ts';

// Runs beside the service that holds the tunnels, whose machine Boat must see at the same address:
//   BOAT_API_KEY=… bun test --timeout 300000 ./test/live/boat-live.test.ts
// It takes two starts.
const {
  BOAT_API_KEY = '',
  BOAT_SNAPSHOT = 'cloud-swe',
  TUNNELS_SOCKET = '/run/cloud-swe-tunnels/api.sock',
} = process.env;

const env = {
  E2B_API_KEY: undefined,
  DOCKER_SANDBOX_URL: undefined,
  DOCKER_SANDBOX_TOKEN: undefined,
  SANDBOX_HOST_URL: undefined,
  SANDBOX_HOST_TOKEN: undefined,
  SANDBOX_HOST_DISK_KEY: undefined,
  BOAT_API_KEY,
  BOAT_SNAPSHOT,
  BOAT_IDLE_MINUTES: 15,
  TUNNELS_SOCKET,
};

const signal = () => AbortSignal.timeout(20_000);
let sandboxId = '';

after(async () => {
  if (sandboxId) await run(deleteWorkspace(env, { provider: 'boat', sandboxId }));
});

/** What a short command prints. Fails when the command does. */
async function sh(sandbox: Sandbox, command: string, seconds = 60) {
  const { exitCode, stdout } = await sandbox.exec(`exec 2>&1; set -e\n${command}`, seconds * 1000);
  assert.equal(exitCode, 0, `${command}\n${stdout}`);

  return stdout.trim();
}

const ECHO = 'postman-echo.com';
const asked = `curl -sS --max-time 20 https://${ECHO}/headers`;

test(
  'a sandbox at Boat works, sleeps, wakes with its files and headers, and is deleted',
  { skip: !BOAT_API_KEY },
  async () => {
    const installationId = crypto.randomUUID();

    const creation = SessionCreation.parse({
      request: { operationId: crypto.randomUUID() },
      template: 'cloud-swe',
      model: { ...model, effort: 'high' },
      sessionId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    });

    const times: string[] = [];
    let since = performance.now();

    const took = (what: string) => {
      times.push(`${what} ${Math.round(performance.now() - since)} ms`);
      since = performance.now();
    };

    ({ sandboxId } = await run(provisionWorkspace(env, 'boat', creation, installationId)));
    const made = { provider: 'boat', sandboxId } as const;
    took('asked');
    assert.equal(await run(waitForWorkspace(env, made)), 'running');
    took('open');
    const sandbox = openSandbox(env, { id: creation.workspaceId, ...made });
    assert.equal(await sh(sandbox, 'id -un'), 'user');
    took('first command');
    assert.equal(
      (await run(provisionWorkspace(env, 'boat', creation, installationId))).sandboxId,
      sandboxId,
      'it is found again',
    );
    await checkSandboxListing(env, 'boat', installationId, sandboxId);
    await checkSandboxAdapter(sandbox);

    // The key is made up. It reaches the host, and nothing in the sandbox has it.
    await sandbox.setHeaders({ [ECHO]: { 'x-made-up': 'made-up-value' } });
    assert.match(await sh(sandbox, asked), /made-up-value/);
    assert.match(
      await sh(sandbox, `docker run --rm curlimages/curl:8.11.1 -sS --max-time 20 https://${ECHO}/headers`, 90),
      /made-up-value/,
    );
    assert.equal(
      await sh(sandbox, 'sudo grep -rls made-up-value /etc /run /var/lib/cswe /home/user /proc/[0-9]*/environ || true'),
      '',
    );
    await sh(sandbox, `agent-browser open https://${ECHO}/headers`, 90);
    assert.match(await sh(sandbox, 'agent-browser get text body'), /made-up-value/);

    await sh(sandbox, 'echo kept > kept; echo browser > /opt/playwright/kept');
    await run(renewWorkspace(env, made, 600));
    since = performance.now();
    await run(sleepWorkspace(env, made));
    took('sleep asked');
    assert.equal(await run(inspectWorkspace(env, made)), 'stopped');
    await assert.rejects(sandbox.info('.', signal()), 'reading it neither works nor wakes it');

    // Boat refuses until the sandbox is saved, and the wake asks again by itself.
    since = performance.now();
    await run(resumeWorkspace(env, made, 600));
    took('wake asked');
    assert.equal(await run(waitForWorkspace(env, made)), 'running');
    took('open');
    assert.equal(await sh(sandbox, 'cat kept /opt/playwright/kept'), 'kept\nbrowser');
    took('first command');
    assert.match(await sh(sandbox, asked), /made-up-value/);
    await sandbox.setHeaders({});
    assert.doesNotMatch(await sh(sandbox, asked), /made-up-value/);

    // It needs all the memory and the swap. The command itself ends well: only the kernel knows what became of its child.
    const identity = { workspaceId: creation.workspaceId, operationId: creation.request.operationId };
    const eats = { command: 'tail /dev/zero; echo went on', cwd: '/home/user', timeoutSeconds: 200 };
    since = performance.now();
    await sh(sandbox, supervisorCommand(sandbox, identity, eats), 220);
    took('out of memory');
    const said = await sh(sandbox, `cat ${commandPrefix(sandbox, identity)}.log`);
    assert.match(said, /went on\n[^]*ran out of memory/);

    await run(deleteWorkspace(env, made));
    await checkDeleteGone(env, made);
    sandboxId = '';
    console.log(times.join('; '));
  },
);
