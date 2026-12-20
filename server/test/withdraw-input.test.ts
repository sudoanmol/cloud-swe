/**
 * Path: server/test/withdraw-input.test.ts
 * Used by: bun run test.
 * Purpose: A user can take back a waiting queued message without stopping the run, while cancelling a steer the model already took stops the run and restores nothing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse } from '@cloud-swe/protocol';

import { heldRig } from './held-rig.ts';
import { waitFor } from './rig.ts';

test(
  'taking back a waiting input keeps the run going, while cancelling a steer the model already took stops the run',
  { timeout: 120_000 },
  async (ctx) => {
    const pool = await heldRig();

    try {
      await ctx.test('a waiting queued message is taken back alone while the run keeps going', async () => {
        const t = await pool.open();
        const first = await t.send('first input');
        await t.call(0);
        const waiting = await t.send('take me back', 'steer');
        const kept = await t.send('keep me', 'followUp');

        const response = await t.cancel(waiting);
        assert.equal(response.status, 202, await response.clone().text());

        assert.deepEqual(CancelRunResponse.parse(await response.json()).restoredMessages, [
          { operationId: waiting.operationId, mode: 'steer', text: 'take me back', attachments: [] },
        ]);

        const after = await t.getSession();
        assert.deepEqual(after.run, { kind: 'running', runId: first.runId }, 'the run is not stopped');
        assert.deepEqual(
          after.pending.map((item) => item.operationId),
          [first.operationId, kept.operationId],
        );

        (await t.call(0)).finish();
        const next = await t.call(1);
        assert.equal(next.body.includes('take me back'), false, 'the model never saw the withdrawn message');
        assert.ok(next.body.includes('keep me'), 'the other message still reaches the model');
        next.finish();

        const done = await waitFor(
          () => t.getSession(),
          (s) => s.run.kind !== 'running',
        );

        assert.equal(done.run.kind, 'completed');
      });

      await ctx.test(
        'a steer the model already took cannot be taken back: cancel stops the run and restores nothing',
        async () => {
          const t = await pool.open();
          await t.send('first input');
          await t.call(0);
          const steer = await t.send('too late to take back', 'steer');

          (await t.call(0)).finish();
          const second = await t.call(1);
          assert.ok(second.body.includes('too late to take back'), 'the model has the steer');

          const placed = await t.getSession();
          assert.equal(placed.pending.find((item) => item.operationId === steer.operationId)?.status, 'running');

          const response = await t.cancel(steer);
          assert.equal(response.status, 202, await response.clone().text());
          assert.deepEqual(CancelRunResponse.parse(await response.json()).restoredMessages, []);

          const stopped = await waitFor(
            () => t.getSession(),
            (s) => s.run.kind !== 'running',
          );

          assert.equal(stopped.run.kind, 'cancelled', 'a placed input is stopped as a run');
          assert.deepEqual(stopped.pending, []);
        },
      );
    } finally {
      await pool.close();
    }
  },
);
