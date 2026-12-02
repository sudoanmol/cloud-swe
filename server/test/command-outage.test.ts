/**
 * Path: server/test/command-outage.test.ts
 * Used by: pnpm test.
 * Purpose: A command rides out a sandbox API outage and an old heartbeat read after one; an orphaned command is stopped on its own schedule; a command whose sandbox is deleted ends as deleted.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import type { CommandIdentity } from '@cloud-swe/protocol';

import { commandSession } from './lifecycle-rig.ts';
import { commandIdentity, commandProgress, waitFor } from './rig.ts';

const FAST = { COMMAND_SILENCE_MS: '2500', COMMAND_STOP_MS: '1500', COMMAND_RECONCILE_MS: '500' };

test(
  'a sandbox API outage longer than a few seconds does not disturb a healthy command',
  { timeout: 60_000 },
  async () => {
    let outage = false;
    let dispatches = 0;

    const session = await commandSession(({ method, path }) => {
      if (path.endsWith('/commands')) dispatches++;

      return outage && method === 'GET' && path.endsWith('/file')
        ? new Response('temporarily unavailable', { status: 503 })
        : undefined;
    }, FAST);

    try {
      await session.send('printf before; sleep 4; printf after');
      // Let the command start before the outage.
      await waitFor(
        async () => dispatches,
        (count) => count >= 1,
      );
      // Let the supervisor write its first heartbeat before the outage starts.
      await setTimeout(400);
      outage = true;
      // The outage ends before the command does.
      await setTimeout(2_000);
      outage = false;
      assert.equal((await session.settled()).run.kind, 'completed');
      assert.equal(session.lastResult()?.isError, false);
      assert.match(session.lastResult()?.output ?? '', /beforeafter/);
      assert.equal(dispatches, 1);
    } finally {
      await session.close();
    }
  },
);

/** A cancelled run whose interruption failed: Pi has dropped the command, but it is still open and unresolved. */
async function orphanedCommand() {
  let stopWrites = false;
  let identity: ReturnType<typeof CommandIdentity.parse> | undefined;

  const session = await commandSession(({ path, body }) => {
    if (path.endsWith('/commands')) identity = commandIdentity(body);

    return stopWrites && path.endsWith('/file') && body.includes('.cancel')
      ? new Response('sandbox unreachable', { status: 503 })
      : undefined;
  }, FAST);

  const active = await session.send('printf started; sleep 30; printf must-not-survive');

  const found = await waitFor(async () => identity);
  // Let the command start in the sandbox before its writes fail.
  await setTimeout(500);
  stopWrites = true;
  const cancelled = await session.post('/cancel', { operationId: crypto.randomUUID(), runId: active.runId });
  assert.equal(cancelled.status, 503, 'the stop marker could not be written, so cancellation is unresolved');
  stopWrites = false;

  const progress = () => commandProgress(found);

  return { session, progress };
}

test(
  'an orphaned command is stopped by its own schedule, with no client reading the session',
  { timeout: 60_000 },
  async () => {
    const { session, progress } = await orphanedCommand();

    try {
      const current = await waitFor(progress, (value) => value?.kind === 'exited');

      assert.equal(current?.kind === 'exited' ? current.termination : current?.kind, 'cancelled');
      assert.doesNotMatch(current?.output ?? '', /must-not-survive/);

      // No Pi commit follows a command the reconciler closes, so it tells the list row itself.
      const run = await waitFor(session.run, (value) => value.kind !== 'uncertain');
      assert.deepEqual(await waitFor(session.listedRun, (value) => value?.kind === run.kind, 10_000), run);
    } finally {
      await session.close();
    }
  },
);

test('a message sent right after an orphan appears is accepted, not refused as busy', { timeout: 60_000 }, async () => {
  const { session } = await orphanedCommand();

  try {
    await session.send();
    assert.equal((await session.settled()).run.kind, 'completed');
  } finally {
    await session.close();
  }
});

test('a command whose sandbox is deleted ends as deleted, not as silent', { timeout: 60_000 }, async () => {
  let sandboxPath: string | undefined;

  const session = await commandSession(({ path }) => {
    if (path.endsWith('/commands')) sandboxPath = path.replace(/\/commands$/, '');

    return undefined;
  }, FAST);

  try {
    await session.send('sleep 30');

    const path = await waitFor(
      async () => sandboxPath,
      (found) => found !== undefined,
    );

    // Gives the command time to start and beat once, so the deletion lands on a running command.
    await setTimeout(500);

    await fetch(new URL(path ?? '', process.env.DOCKER_SANDBOX_URL), {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN },
    });

    assert.equal((await session.settled()).run.kind, 'completed');
    assert.match(session.lastResult()?.output ?? '', /sandbox was deleted/);
  } finally {
    await session.close();
  }
});

test('an old heartbeat read just after an outage does not end a running command', { timeout: 60_000 }, async () => {
  let dispatchedAt: number | undefined;
  let stale: string | undefined;
  let replayed = false;

  const session = await commandSession(async ({ method, path }, forward) => {
    if (path.endsWith('/commands')) dispatchedAt ??= Date.now();

    if (method !== 'GET' || !path.endsWith('/file') || dispatchedAt === undefined) return undefined;
    const elapsed = Date.now() - dispatchedAt;

    if (elapsed < 600) {
      const response = await forward();
      stale = await response.text();

      return new Response(stale, { status: response.status });
    }

    // Longer than the configured 2.5 s silence limit, then one read that still shows the heartbeat from before it.
    if (elapsed < 3_200) return new Response('sandbox unreachable', { status: 503 });

    if (!replayed && stale !== undefined) {
      replayed = true;

      return new Response(stale, { status: 200 });
    }

    return undefined;
  }, FAST);

  try {
    await session.send('sleep 5; printf finished');
    assert.equal((await session.settled()).run.kind, 'completed');
    assert.ok(replayed, 'the stale read was served');
    assert.equal(session.lastResult()?.isError, false);
    assert.match(session.lastResult()?.output ?? '', /finished/);
  } finally {
    await session.close();
  }
});
