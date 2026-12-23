import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse } from '@cloud-swe/protocol';

import { heldRig } from '../support/held-rig.ts';
import { refusal } from '../support/rig.ts';

test('native steering, FIFO follow-ups and run-targeted cancellation survive retries and restart', async () => {
  await using held = await heldRig();
  const { rig, calls, sessionId, call, getSession, send, cancel } = await held.open();

  const noRun = await rig.api(rig.conversation(sessionId) + '/cancel', { operationId: crypto.randomUUID() });
  assert.equal(noRun.status, 400);

  const first = await send('first input');
  await call(0);
  const follow1 = await send('follow-up one', 'followUp');
  const follow2 = await send('follow-up two', 'followUp');
  const drop = await send('withdraw this queued input', 'followUp');
  const steer = await send('steer at the next boundary', 'steer');
  await send('second steer at the same boundary', 'steer');
  const active = await getSession();
  assert.deepEqual(active.run, { kind: 'running', runId: first.runId });
  assert.equal(active.pending.length, 6);
  assert.ok(active.pending.some((item) => item.operationId === steer.operationId && item.mode === 'steer'));
  assert.ok(active.pending.some((item) => item.operationId === follow1.operationId && item.status === 'queued'));

  const conflict = await rig.submit(sessionId, {
    operationId: steer.operationId,
    text: 'steer at the next boundary',
    mode: 'followUp',
  });

  assert.equal(conflict.status, 409);

  const cancelId = crypto.randomUUID();
  const cancelReceipt = await rig.cancelled(await cancel(drop, cancelId));
  assert.deepEqual(cancelReceipt.restoredMessages, [
    { operationId: drop.operationId, mode: 'followUp', text: 'withdraw this queued input', attachments: [] },
  ]);
  assert.deepEqual(await rig.cancelled(await cancel(drop, cancelId)), cancelReceipt);
  assert.deepEqual(
    CancelRunResponse.parse(await (await rig.api(`/v1/sessions/${sessionId}/operations/${cancelId}`)).json()),
    cancelReceipt,
  );
  assert.deepEqual((await getSession()).run, { kind: 'running', runId: first.runId });
  assert.equal((await getSession()).pending.length, 5);
  assert.equal((await rig.send(sessionId, 'wrong action', cancelId)).status, 409);
  assert.equal((await cancel(first, first.operationId)).status, 409);
  assert.equal((await cancel(first, cancelId)).status, 409);

  (await call(0)).finish();
  const secondCall = await call(1);
  assert.ok(secondCall.body.includes('steer at the next boundary'));
  assert.ok(secondCall.body.includes('second steer at the same boundary'), 'all steers enter at one boundary');
  assert.ok(secondCall.body.includes('follow-up one'));
  assert.equal(secondCall.body.includes('follow-up two'), false, 'one follow-up per native final boundary');
  assert.equal(secondCall.body.includes('withdraw this queued input'), false);
  secondCall.finish();
  await call(2);
  assert.ok(calls[2]?.body.includes('follow-up two'));

  const alsoWithdrawn = await send('queued behind active cancellation', 'followUp');
  const activeCancelId = crypto.randomUUID();
  const activeCancellation = await rig.cancelled(await cancel(follow2, activeCancelId));
  assert.deepEqual(activeCancellation.restoredMessages, [
    {
      operationId: alsoWithdrawn.operationId,
      mode: 'followUp',
      text: 'queued behind active cancellation',
      attachments: [],
    },
  ]);
  assert.equal((await getSession()).run.kind, 'cancelled');
  assert.deepEqual((await getSession()).pending, [], 'native active cancellation withdraws its follow-ups too');
  (await call(2)).finish();

  const successor = await send('successor input');
  await call(3);
  const stale = await cancel(follow2);
  assert.deepEqual(await refusal(stale), { status: 409, code: 'run_not_active' });
  assert.equal((await cancel(follow2, activeCancelId)).status, 202, 'deduplication precedes stale-run checks');
  assert.deepEqual((await getSession()).run, { kind: 'running', runId: successor.runId });
  assert.equal((await cancel(alsoWithdrawn)).status, 409);
  assert.equal((await cancel(successor)).status, 202);
  (await call(3)).finish();
  assert.deepEqual((await getSession()).run, { kind: 'cancelled', runId: successor.runId });

  await rig.restart();
  assert.deepEqual(await rig.cancelled(await cancel(follow2, activeCancelId)), activeCancellation);
  assert.equal((await getSession()).run.kind, 'cancelled');
  assert.equal(calls.length, 4, 'restart and cancel retries launch no extra model requests');
});
