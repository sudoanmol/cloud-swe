import assert from 'node:assert/strict';
import test from 'node:test';

import type { CommandIdentity } from '../../src/commands/supervisor.ts';
import { commandSession } from '../support/lifecycle-rig.ts';
import { waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress } from '../support/sandbox-reader.ts';

const FAST = { COMMAND_SILENCE_MS: '2500', COMMAND_STOP_MS: '1500', COMMAND_RECONCILE_MS: '500' };

/** A cancelled run whose interruption failed: the run has let go of the command, but it is still open and unresolved. */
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
  const cancelled = await session.cancel(active.runId);
  assert.equal(cancelled.status, 503, 'the stop marker could not be written, so cancellation is unresolved');
  stopWrites = false;

  const progress = () => commandProgress(found);
  const deleteSandbox = () => session.sandbox(found.workspaceId, '', undefined, 'DELETE');

  return { session, progress, runId: active.runId, deleteSandbox };
}

test('an orphaned command is stopped by its own schedule, with no client reading the session', async () => {
  const { session, progress } = await orphanedCommand();
  await using _ = session;

  const current = await waitFor(progress, (value) => value?.kind === 'exited');

  assert.equal(current?.kind === 'exited' ? current.termination : current?.kind, 'cancelled');
  assert.doesNotMatch(current?.output ?? '', /must-not-survive/);

  // Nothing is added to the transcript when the reconciler closes a command, so it tells the list row itself.
  const run = await waitFor(session.run, (value) => value.kind !== 'uncertain');
  assert.deepEqual(await waitFor(session.listedRun, (value) => value?.kind === run.kind, 10_000), run);
});

test('a message sent right after an orphan appears is accepted, not refused as busy', async () => {
  const { session } = await orphanedCommand();
  await using _ = session;

  await session.send();
  assert.equal((await session.settled()).run.kind, 'completed');
});

test('a command that could not be stopped ends when its sandbox is deleted, and the stop is confirmed', async () => {
  const { session, runId, deleteSandbox } = await orphanedCommand();
  await using _ = session;
  await deleteSandbox();
  assert.equal((await session.cancel(runId)).status, 202);
  assert.equal((await session.run()).kind, 'cancelled');
});

test('nobody has to ask for a command to end with its deleted sandbox', async () => {
  const { session, deleteSandbox } = await orphanedCommand();
  await using _ = session;
  await deleteSandbox();
  await waitFor(session.listedRun, (run) => run?.kind === 'cancelled', 5_000);
});

test('a command whose sandbox is deleted ends as deleted, not as silent', async () => {
  let identity: ReturnType<typeof CommandIdentity.parse> | undefined;

  await using session = await commandSession(({ path, body }) => {
    if (path.endsWith('/commands')) identity = commandIdentity(body);

    return undefined;
  }, FAST);

  await session.send('sleep 30');

  // The command has started and beaten once, so the deletion lands on a running command.
  const found = await waitFor(async () => identity);
  await waitFor(
    () => commandProgress(found),
    (progress) => progress?.kind === 'running' && progress.heartbeat > 0,
  );

  await session.sandbox(found.workspaceId, '', undefined, 'DELETE');

  assert.equal((await session.settled()).run.kind, 'completed');
  assert.match(session.lastOutput(), /sandbox was deleted/);
});

/** Runs `command` with `read` answering for its progress file, and checks that it still ends by itself, sent once. */
async function survives(
  command: string,
  read: (sinceDispatch: number, forward: () => Promise<Response>) => Promise<Response | undefined>,
) {
  let dispatchedAt: number | undefined;
  let dispatches = 0;

  await using session = await commandSession(async ({ method, path }, forward) => {
    if (path.endsWith('/commands')) {
      dispatches++;
      // oxlint-disable-next-line tests/no-wall-clock -- fake outage proxy times failure window against live server polling.
      dispatchedAt ??= Date.now();
    }

    return method === 'GET' && path.endsWith('/file') && dispatchedAt !== undefined
      ? // oxlint-disable-next-line tests/no-wall-clock -- elapsed time since dispatch in fake outage proxy.
        read(Date.now() - dispatchedAt, forward)
      : undefined;
  }, FAST);

  await session.send(command);
  assert.equal((await session.settled()).run.kind, 'completed');
  assert.equal(session.lastResult()?.isError, false);
  assert.match(session.lastOutput(), /finished/);
  assert.equal(dispatches, 1, 'an outage never redispatches the command');
}

test('an outage past the silence limit, then an old heartbeat, does not end a running command', async () => {
  let stale = '';
  let capturedAt: number | undefined;
  let replayed = false;

  await survives('sleep 5; printf finished', async (_sinceDispatch, forward) => {
    // The first look that reads the progress file is the one whose heartbeat the outage hides.
    if (capturedAt === undefined) {
      const response = await forward();
      const text = await response.text();
      if (!response.ok) return new Response(text, { status: response.status });
      stale = text;
      // oxlint-disable-next-line tests/no-wall-clock -- fake outage proxy measures outage duration past 2.5 s silence limit.
      capturedAt = Date.now();

      return new Response(text, { status: response.status });
    }

    // oxlint-disable-next-line tests/no-wall-clock -- fake outage lasts past the configured 2.5 s silence limit.
    if (Date.now() - capturedAt < 3_200) return new Response('sandbox unreachable', { status: 503 });

    if (replayed) return undefined;
    replayed = true;

    return new Response(stale, { status: 200 });
  });

  assert.ok(replayed, 'the stale read was served');
});

// A read right after a wake succeeds and leaves reachedAt alone, and it can land before the woken supervisor beats again.
test('a read right after a wake past the silence limit, seeing the heartbeat from before the pause, does not end a running command', async () => {
  let stale: string | undefined;
  let held = false;

  await survives('sleep 6; printf finished', async (sinceDispatch, forward) => {
    if (held) return undefined;
    const response = await forward();
    const text = await response.text();

    // Each read the poll has already judged: the last one before the pause is what the sandbox still shows after it.
    if (sinceDispatch < 1_000 || stale === undefined) {
      if (response.ok) stale = text;

      return new Response(text, { status: response.status });
    }

    held = true;
    // oxlint-disable-next-line tests/no-real-time-wait -- simulates a slow resume longer than the 2.5 s silence limit.
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    return new Response(stale, { status: 200 });
  });

  assert.ok(held, 'the slow stale read was served');
});
