import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Job } from '../../src/lib/job.ts';
import { printed, waitFor } from '../support/rig.ts';

const reaches = (runs: () => number, wanted: number) => waitFor(runs, (count) => count === wanted);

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
  await reaches(() => runs, 3);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period of six intervals proving the job stopped.
  await sleep(30);
  assert.equal(runs, 3);

  job.watch();
  await reaches(() => runs, 4);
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
  await reaches(() => runs, 1);
  job.watch();
  gate.resolve();
  await reaches(() => runs, 2);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period proving no third step runs.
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
        // oxlint-disable-next-line tests/no-real-time-wait -- holds step in flight while stop() is called.
        await sleep(20);
        ended = true;

        return true;
      },
    });

    job.watch();
    await reaches(() => runs, 2);
    await job.stop();
    assert.ok(ended, 'stop waits for the running step');
    job.watch();
    // oxlint-disable-next-line tests/no-real-time-wait -- quiet period proving a stopped job stays stopped.
    await sleep(30);
    assert.equal(runs, 2);
  });

  assert.match(output, /Job flaky failed/);
  assert.match(output, /TypeError/);
  assert.doesNotMatch(output, /secret upstream detail/);
});
