/**
 * Path: server/test/workspace.test.ts
 * Used by: pnpm test.
 * Purpose: The workspace backend contract through the Docker double: provisioning, listing, readiness polling, and lifecycle settings.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionCreation, WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';

import { inspectWorkspace, provisionWorkspace, waitForWorkspace } from '../src/workspaces/index.ts';
import { timingSettings, workspaceSettings } from '../src/workspaces/settings.ts';
import { sandboxLedger } from './rig.ts';
import { checkDeleteGone, checkDeletePaused, checkSandboxAdapter, checkSandboxListing } from './sandbox-live.ts';

const sandboxId = 'fa879d6e-bd71-48df-a621-f070c8df45da';

const dockerConfig = {
  WORKSPACE_BACKEND: 'docker',
  DOCKER_SANDBOX_URL: 'http://sandbox.invalid',
  DOCKER_SANDBOX_TOKEN: 'transport-only',
} satisfies Parameters<typeof inspectWorkspace>[0];

function creation(): SessionCreation {
  return SessionCreation.parse({
    request: {
      operationId: crypto.randomUUID(),
      template: 'base',
      model: { provider: 'anthropic', id: 'configured-model' },
    },
    template: 'base',
    model: { provider: 'anthropic', id: 'configured-model', effort: 'high' },
    sessionId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });
}

const sandboxInfo = (state: string) =>
  Response.json({ provider: 'docker', id: sandboxId, state, root: `/workspace/${sandboxId}` });

function advance<A, E>(operation: Effect.Effect<A, E>, milliseconds: number): Promise<A> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(operation);
      yield* TestClock.adjust(milliseconds);

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

test('readiness polling stops after 30 inspections without wall-clock sleeps', async (t) => {
  let inspections = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    inspections++;

    return sandboxInfo('starting');
  });

  assert.equal(await advance(waitForWorkspace(dockerConfig, sandboxId), 58_000), 'starting');
  assert.equal(inspections, 30);
});

test('a new sandbox is polled until it leaves starting', async (t) => {
  const states = ['starting', 'running'];
  t.mock.method(globalThis, 'fetch', async () => sandboxInfo(states.shift() ?? 'running'));

  assert.equal(await advance(waitForWorkspace(dockerConfig, sandboxId), 2000), 'running');
  assert.deepEqual(states, []);
});

test('cancellation stops scheduled readiness polling', async (t) => {
  let inspections = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    inspections++;

    return sandboxInfo('starting');
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(waitForWorkspace(dockerConfig, sandboxId));
      yield* TestClock.adjust(1000);
      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(60_000);
      assert.equal(inspections, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

test(
  'the Docker double provisions idempotently, passes the checks every provider must, and refuses a wrong token',
  { timeout: 120_000 },
  async () => {
    const config = {
      WORKSPACE_BACKEND: 'docker',
      DOCKER_SANDBOX_URL: process.env.DOCKER_SANDBOX_URL,
      DOCKER_SANDBOX_TOKEN: process.env.DOCKER_SANDBOX_TOKEN,
    } satisfies Parameters<typeof inspectWorkspace>[0];

    const input = creation();
    const catalogId = crypto.randomUUID();
    const sandboxes = sandboxLedger();
    sandboxes.add(input.workspaceId);

    try {
      assert.equal(await Effect.runPromise(inspectWorkspace(config, input.workspaceId)), 'deleted', 'not provisioned');
      assert.equal(await Effect.runPromise(provisionWorkspace(config, input, catalogId)), input.workspaceId);
      assert.equal(
        await Effect.runPromise(provisionWorkspace(config, input, catalogId)),
        input.workspaceId,
        'provisioning is idempotent',
      );
      assert.equal(await Effect.runPromise(inspectWorkspace(config, input.workspaceId)), 'running');
      await checkSandboxListing(config, catalogId, input.workspaceId);
      await assert.rejects(Effect.runPromise(inspectWorkspace(config, 'not-a-workspace-id')), {
        _tag: 'WorkspaceError',
        reason: 'invalid_response',
      });
      // The double answers 401, which is a refusal: nothing was acted on.
      await assert.rejects(
        Effect.runPromise(inspectWorkspace({ ...config, DOCKER_SANDBOX_TOKEN: 'wrong-token' }, input.workspaceId)),
        { _tag: 'WorkspaceError', reason: 'refused' },
      );

      // The same checks E2B passes in e2b-live.test.ts, so the double every Docker test trusts stays at parity.
      const workspace = WorkspaceRecord.parse({
        id: input.workspaceId,
        sessionId: input.sessionId,
        provider: 'docker',
        sandboxId: input.workspaceId,
      });

      await checkSandboxAdapter(config, workspace);

      // `stop` is the double's stand-in for an E2B pause.
      const stopped = await fetch(new URL(`/workspaces/${input.workspaceId}/stop`, config.DOCKER_SANDBOX_URL), {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.DOCKER_SANDBOX_TOKEN ?? ''}`, 'Content-Type': 'application/json' },
        body: '{}',
      });

      assert.equal(stopped.status, 200);
      await checkDeletePaused(config, input.workspaceId);
      await checkDeleteGone(config, input.workspaceId);
    } finally {
      await sandboxes.deleteAll();
    }
  },
);

test('the run deadline is three keep-alive intervals, and nonsense settings are refused', () => {
  assert.equal(workspaceSettings({ MAX_SANDBOXES: '2', KEEPALIVE_INTERVAL_SECONDS: '1' }).ttlSeconds, 3);
  assert.throws(() => workspaceSettings({ MAX_SANDBOXES: '0' }));

  assert.deepEqual(timingSettings({}), {
    sandboxStateCacheMs: 15_000,
    commandSilenceMs: 15_000,
    commandStopMs: 5_000,
    commandReconcileMs: 5_000,
    backgroundConfirmMs: 2_000,
    backgroundStartWaitMs: 5_000,
    gitRetryDelaysMs: [2_000, 4_000, 8_000, 16_000, 30_000],
    signInCodeTtlSeconds: 60,
    deliveryIntervalMs: 15_000,
    sseHeartbeatMs: 15_000,
    titleTimeoutMs: 30_000,
  });

  assert.deepEqual(
    timingSettings({ COMMAND_SILENCE_MS: '2500', GIT_RETRY_DELAYS_MS: '50, 100, 150' }).gitRetryDelaysMs,
    [50, 100, 150],
  );
  assert.throws(() => timingSettings({ COMMAND_SILENCE_MS: '0' }));
  assert.throws(() => timingSettings({ GIT_RETRY_DELAYS_MS: 'abc' }));
});
