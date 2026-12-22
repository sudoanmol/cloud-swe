/**
 * Path: server/test/command-outage.test.ts
 * Used by: bun run test.
 * Purpose: A command rides out a sandbox API outage longer than the silence limit and an old heartbeat read after it, and a slow read that wakes a paused sandbox, and is dispatched once; an orphaned command is stopped on its own schedule; a command whose sandbox is deleted ends as deleted.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CommandIdentity } from '@cloud-swe/protocol';

import { commandSession } from './lifecycle-rig.ts';
import { waitFor } from './rig.ts';
import { commandIdentity, commandProgress } from './sandbox-reader.ts';
import { DOCKER } from './server.ts';

const FAST = { COMMAND_SILENCE_MS: '2500', COMMAND_STOP_MS: '1500', COMMAND_RECONCILE_MS: '500' };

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
  // The command runs in the sandbox before its writes fail.
  await waitFor(() => commandProgress(found));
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
  let identity: ReturnType<typeof CommandIdentity.parse> | undefined;

  const session = await commandSession(({ path, body }) => {
    if (path.endsWith('/commands')) {
      sandboxPath = path.replace(/\/commands$/, '');
      identity = commandIdentity(body);
    }

    return undefined;
  }, FAST);

  try {
    await session.send('sleep 30');

    const path = await waitFor(
      async () => sandboxPath,
      (found) => found !== undefined,
    );

    // The command has started and beaten once, so the deletion lands on a running command.
    const found = await waitFor(async () => identity);
    await waitFor(
      () => commandProgress(found),
      (progress) => progress?.kind === 'running' && progress.heartbeat > 0,
    );

    await fetch(new URL(path ?? '', DOCKER.DOCKER_SANDBOX_URL), {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + DOCKER.DOCKER_SANDBOX_TOKEN },
    });

    assert.equal((await session.settled()).run.kind, 'completed');
    assert.match(session.lastResult()?.output ?? '', /sandbox was deleted/);
  } finally {
    await session.close();
  }
});

test(
  'an outage past the silence limit, then an old heartbeat, does not end a running command',
  { timeout: 60_000 },
  async () => {
    let dispatchedAt: number | undefined;
    let dispatches = 0;
    let stale: string | undefined;
    let replayed = false;

    const session = await commandSession(async ({ method, path }, forward) => {
      if (path.endsWith('/commands')) {
        dispatches++;
        dispatchedAt ??= Date.now();
      }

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
      assert.equal(dispatches, 1, 'an outage never redispatches the command');
    } finally {
      await session.close();
    }
  },
);

// On E2B a read of a paused sandbox resumes it, so it succeeds and leaves reachedAt alone, and it can land before the
// woken supervisor beats again.
test(
  'a read that wakes a paused sandbox past the silence limit, seeing the heartbeat from before the pause, does not end a running command',
  { timeout: 60_000 },
  async () => {
    let dispatchedAt: number | undefined;
    let dispatches = 0;
    let stale: string | undefined;
    let held = false;

    const session = await commandSession(async ({ method, path }, forward) => {
      if (path.endsWith('/commands')) {
        dispatches++;
        dispatchedAt ??= Date.now();
      }

      if (method !== 'GET' || !path.endsWith('/file') || dispatchedAt === undefined || held) return undefined;
      const response = await forward();
      const text = await response.text();

      // Each read the poll has already judged: the last one before the pause is what the sandbox still shows after it.
      if (Date.now() - dispatchedAt < 1_000 || stale === undefined) {
        if (response.ok) stale = text;

        return new Response(text, { status: response.status });
      }

      // The resume takes longer than the configured 2.5 s silence limit, and the read lands before the next beat.
      held = true;
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      return new Response(stale, { status: 200 });
    }, FAST);

    try {
      await session.send('sleep 6; printf finished');
      assert.equal((await session.settled()).run.kind, 'completed');
      assert.ok(held, 'the slow stale read was served');
      assert.equal(session.lastResult()?.isError, false);
      assert.match(session.lastResult()?.output ?? '', /finished/);
      assert.equal(dispatches, 1, 'an outage never redispatches the command');
    } finally {
      await session.close();
    }
  },
);
