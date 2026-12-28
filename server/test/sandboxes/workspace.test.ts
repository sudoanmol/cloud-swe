import assert from 'node:assert/strict';
import test from 'node:test';

import { Clock, Duration, Effect, Exit, Scope } from 'effect';
import { TestClock } from 'effect/testing';

import { inspectWorkspace, openSandbox, waitingForWorkspace } from '../../src/sandboxes/index.ts';
import { sandboxTtls } from '../../src/sandboxes/settings.ts';
import { SessionCreation } from '../../src/sandboxes/store.ts';
import {
  checkDeleteGone,
  checkDeletePaused,
  checkSandboxAdapter,
  checkSandboxListing,
  provisionWorkspace,
  run,
} from '../support/sandbox-live.ts';
import { sandboxFetch, sandboxLedger } from '../support/sandbox-reader.ts';
import { DOCKER } from '../support/server.ts';

const sandboxId = 'fa879d6e-bd71-48df-a621-f070c8df45da';

const dockerConfig = {
  DOCKER_SANDBOX_URL: 'http://sandbox.invalid',
  DOCKER_SANDBOX_TOKEN: 'transport-only',
};

function creation(): SessionCreation {
  return SessionCreation.parse({
    request: {
      operationId: crypto.randomUUID(),
      model: { provider: 'anthropic', id: 'configured-model' },
    },
    model: { provider: 'anthropic', id: 'configured-model', effort: 'high' },
    sessionId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });
}

const sandboxInfo = (state: string) => Response.json({ state });

test('readiness polling waits until a sandbox leaves starting and stops after 30 inspections', async (t) => {
  const states = ['starting', 'running'];
  const waits: number[] = [];
  let reply = () => sandboxInfo(states.shift() ?? 'running');
  t.mock.method(globalThis, 'fetch', async () => reply());

  const runOnClock = async () => {
    const scope = Effect.runSync(Scope.make());
    const base = await Effect.runPromise(TestClock.make().pipe(Scope.provide(scope)));
    const clock: Clock.Clock = {
      ...base,
      sleep: (duration) => Effect.sync(() => void waits.push(Duration.toMillis(duration))),
    };

    try {
      return await Effect.runPromise(
        Effect.provideService(waitingForWorkspace(dockerConfig, { provider: 'docker', sandboxId }), Clock.Clock, clock),
      );
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  };

  assert.equal(await runOnClock(), 'running');
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(states, []);

  let inspections = 0;

  reply = () => {
    inspections++;

    return sandboxInfo('starting');
  };

  assert.equal(await runOnClock(), 'starting');
  assert.equal(waits.length, 30, 'one wait between two inspections');
  assert.equal(inspections, 30);
});

test('the Docker double provisions idempotently, passes the checks every provider must, and refuses a wrong token', async () => {
  const config = DOCKER;
  const input = creation();
  const installationId = crypto.randomUUID();
  const made = { provider: 'docker', sandboxId: input.workspaceId } as const;
  await using sandboxes = sandboxLedger();
  sandboxes.add(input.workspaceId);

  assert.equal(await run(inspectWorkspace(config, made)), 'deleted', 'not provisioned');
  assert.equal((await run(provisionWorkspace(config, 'docker', input, installationId))).sandboxId, input.workspaceId);
  assert.equal(
    (await run(provisionWorkspace(config, 'docker', input, installationId))).sandboxId,
    input.workspaceId,
    'provisioning is idempotent',
  );
  assert.equal(await run(inspectWorkspace(config, made)), 'running');
  await checkSandboxListing(config, 'docker', installationId, input.workspaceId);
  await assert.rejects(run(inspectWorkspace(config, { ...made, sandboxId: 'not-a-workspace-id' })), {
    reason: 'invalid_response',
  });
  // The double answers 401, which is a refusal: nothing was acted on.
  await assert.rejects(run(inspectWorkspace({ ...config, DOCKER_SANDBOX_TOKEN: 'wrong-token' }, made)), {
    reason: 'refused',
  });

  // The same checks the real ones pass in test/live/, so the double every Docker test trusts stays at parity.
  await checkSandboxAdapter(
    openSandbox(config, { id: input.workspaceId, provider: 'docker', sandboxId: input.workspaceId }),
  );

  assert.equal((await sandboxFetch(input.workspaceId, '/stop', { method: 'POST', body: '{}' })).status, 200);
  await checkDeletePaused(config, made);
  await checkDeleteGone(config, made);
});

test('the run deadline is three keep-alive intervals, and each provider says how long an idle sandbox stays awake', () => {
  const ttls = (seconds: number, provider: Parameters<typeof sandboxTtls>[1]) =>
    sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS: seconds, BOAT_IDLE_MINUTES: 15 }, provider);
  assert.deepEqual(ttls(1, 'docker'), { active: 3, idle: 600, spent: 3 });
  assert.deepEqual(ttls(300, 'docker'), { active: 900, idle: 600, spent: 60 });
  assert.deepEqual(ttls(120, 'vm'), { active: 360, idle: 3600, spent: 60 });
  assert.deepEqual(ttls(120, 'boat'), { active: 900, idle: 900, spent: 60 });
});
