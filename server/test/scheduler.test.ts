/**
 * Path: server/test/scheduler.test.ts
 * Used by: bun run test.
 * Purpose: A job runs while its step asks for more, again when it was asked for meanwhile or failed, and never after it is stopped.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Job } from '../src/scheduler.ts';
import { printed, waitFor } from './rig.ts';

test('a job runs until its step has nothing left, and a repeated watch arms it once', async () => {
  let left = 3;
  let runs = 0;

  const job = new Job({
    name: 'count',
    everyMs: 5,
    step: async () => {
      runs++;

      return --left > 0;
    },
  });

  for (let index = 0; index < 5; index++) job.watch();
  await waitFor(
    () => runs,
    (count) => count === 3,
  );
  await sleep(30);
  assert.equal(runs, 3);

  job.watch();
  await waitFor(
    () => runs,
    (count) => count === 4,
  );
  await job.stop();
});

test('a watch during a step runs another, whatever that step returns', async () => {
  const gate = Promise.withResolvers<void>();
  let runs = 0;

  const job = new Job({
    name: 'gated',
    everyMs: 5,
    step: async () => {
      if (++runs === 1) await gate.promise;

      return false;
    },
  });

  job.watch();
  await waitFor(
    () => runs,
    (count) => count === 1,
  );
  job.watch();
  gate.resolve();
  await waitFor(
    () => runs,
    (count) => count === 2,
  );
  await sleep(20);
  assert.equal(runs, 2);
  await job.stop();
});

test('a failed step is logged without its message and tried again; a stopped job waits for its step and ends', async () => {
  let runs = 0;
  let ended = false;

  const output = await printed(async () => {
    const job = new Job({
      name: 'flaky',
      everyMs: 5,
      step: async () => {
        if (++runs === 1) throw new TypeError('secret upstream detail');
        await sleep(20);
        ended = true;

        return true;
      },
    });

    job.watch();
    await waitFor(
      () => runs,
      (count) => count === 2,
    );
    await job.stop();
    assert.ok(ended, 'stop waits for the running step');
    job.watch();
    await sleep(30);
    assert.equal(runs, 2);
  });

  assert.match(output, /Job flaky failed/);
  assert.match(output, /TypeError/);
  assert.doesNotMatch(output, /secret upstream detail/);
});
