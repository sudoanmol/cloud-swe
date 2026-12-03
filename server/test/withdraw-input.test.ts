/**
 * Path: server/test/withdraw-input.test.ts
 * Used by: pnpm test.
 * Purpose: A user can take back one waiting steer or follow-up without stopping the run, and what happens when the model got it first.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, CancelRunResponse, OperationReceipt } from '@cloud-swe/protocol';
import type { Response as WorkerResponse } from 'miniflare';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { model, waitFor } from './rig.ts';

type Mode = 'steer' | 'followUp';

/** A rig whose model answers are held until the test finishes each one, as the model requests arrive. */
async function heldRig() {
  const rig = await lifecycleRig();
  const calls: Array<{ body: string; finish: () => void }> = [];

  rig.setAnswer(
    (body, request) =>
      new Promise<WorkerResponse>((resolve) => {
        const finish = () => resolve(modelAnswer(model.id));
        calls.push({ body, finish });
        request.signal.addEventListener('abort', finish, { once: true });
      }),
  );

  const session = await rig.create();
  const path = `/v1/sessions/${session.id}/conversations/1`;

  return {
    rig,
    calls,
    call: (index: number) => waitFor(async () => calls[index]),
    getSession: () => rig.session(session.id),
    send: async (text: string, mode: Mode | 'reject' = 'reject') => {
      const response = await rig.api(path + '/messages', { operationId: crypto.randomUUID(), text, mode });
      assert.equal(response.status, 202, await response.clone().text());

      return OperationReceipt.parse(await response.json());
    },
    cancel: (receipt: OperationReceipt) =>
      rig.api(path + '/cancel', { operationId: crypto.randomUUID(), runId: receipt.runId }),
    close: async () => {
      for (const pending of calls) pending.finish();
      await rig.close();
    },
  };
}

for (const mode of ['steer', 'followUp'] as const) {
  test(`a waiting ${mode} message is taken back alone while the run keeps going`, { timeout: 120_000 }, async () => {
    const t = await heldRig();

    try {
      const first = await t.send('first input');
      await t.call(0);
      const waiting = await t.send(`take me back (${mode})`, mode);
      const kept = await t.send('keep me', mode);

      const before = await t.getSession();
      assert.deepEqual(
        before.pending.find((item) => item.operationId === waiting.operationId),
        {
          operationId: waiting.operationId,
          runId: waiting.runId,
          mode,
          status: 'queued',
          text: `take me back (${mode})`,
          attachments: [],
        },
      );

      const response = await t.cancel(waiting);
      assert.equal(response.status, 202, await response.clone().text());

      assert.deepEqual(CancelRunResponse.parse(await response.json()).restoredMessages, [
        { operationId: waiting.operationId, mode, text: `take me back (${mode})`, attachments: [] },
      ]);

      const after = await t.getSession();
      assert.deepEqual(after.run, { kind: 'running', runId: first.runId }, 'the run is not stopped');
      assert.deepEqual(
        after.pending.map((item) => item.operationId),
        [first.operationId, kept.operationId],
        'the running input and the other waiting message stay; only the withdrawn one left',
      );

      (await t.call(0)).finish();
      const next = await t.call(1);
      assert.equal(next.body.includes(`take me back (${mode})`), false, 'the model never saw the withdrawn message');
      assert.ok(next.body.includes('keep me'), 'the other message still reaches the model');
      next.finish();

      const done = await waitFor(
        () => t.getSession(),
        (s) => s.run.kind !== 'running',
      );

      assert.equal(done.run.kind, 'completed', 'the run completes normally');
      assert.equal(JSON.stringify(t.calls.map((c) => c.body)).includes(`take me back (${mode})`), false);
    } finally {
      await t.close();
    }
  });
}

test(
  'a steer the model already took cannot be taken back: the cancel stops the run and restores nothing',
  { timeout: 120_000 },
  async () => {
    const t = await heldRig();

    try {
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
    } finally {
      await t.close();
    }
  },
);

test(
  'a follow-up asked for after its run ended is refused as run_not_active and restored nowhere',
  { timeout: 120_000 },
  async () => {
    const t = await heldRig();

    try {
      await t.send('first input');
      await t.call(0);
      const late = await t.send('too late', 'followUp');

      (await t.call(0)).finish();
      (await t.call(1)).finish();

      const done = await waitFor(
        () => t.getSession(),
        (s) => s.run.kind !== 'running' && s.pending.length === 0,
      );

      assert.equal(done.run.kind, 'completed');
      assert.ok(t.calls[1]?.body.includes('too late'), 'the model got the follow-up');

      const response = await t.cancel(late);
      assert.equal(response.status, 409);
      assert.equal(ApiError.parse(await response.json()).error.code, 'run_not_active');
      assert.equal((await t.getSession()).run.kind, 'completed');
    } finally {
      await t.close();
    }
  },
);
