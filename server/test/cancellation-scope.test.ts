/**
 * Path: server/test/cancellation-scope.test.ts
 * Used by: pnpm test.
 * Purpose: Which pending inputs a cancellation takes with it, and which runs count as over for one that takes subagents.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Thread } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';

import { cancellationScope, endedRun } from '../src/sessions/cancellation.ts';

function pending(status: 'queued' | 'running') {
  const operationId = crypto.randomUUID();

  const operation = MessageOperation.parse({
    request: { operationId, mode: 'followUp', text: operationId },
    model: { provider: 'anthropic', id: 'claude-sonnet-5-5' },
    receipt: {
      operationId,
      sessionId: crypto.randomUUID(),
      conversationId: '1',
      runId: crypto.randomUUID(),
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    },
    state: 'accepted',
    source: 'user',
  });

  return { operation, status };
}

test('a cancelled uncertain run stays in scope while other inputs are pending', () => {
  // A target that settled natively but owns unresolved remote work is not in the pending list.
  const target = pending('running');
  const queued = pending('queued');

  assert.deepEqual(cancellationScope(target, [queued]), [target, queued]);
});

test('a placed input takes the pending scope and a queued input is withdrawn alone', () => {
  const running = pending('running');
  const queued = pending('queued');

  assert.deepEqual(cancellationScope(running, [running, queued]), [running, queued]);
  assert.deepEqual(cancellationScope(queued, [running, queued]), [queued]);
  assert.deepEqual(cancellationScope(running, []), [running]);
});

test('a run is over once it completed, was cancelled or failed, and an unconfirmed admission is not', () => {
  const runId = crypto.randomUUID();
  const run = (value: Record<string, string>) => Thread.shape.run.parse({ runId, ...value });

  assert.equal(endedRun(run({ kind: 'completed' }), runId), true);
  assert.equal(endedRun(run({ kind: 'cancelled' }), runId), true);
  assert.equal(endedRun(run({ kind: 'failed', code: 'internal', message: 'It failed' }), runId), true);
  assert.equal(endedRun(run({ kind: 'completed' }), crypto.randomUUID()), false);
  assert.equal(endedRun(run({ kind: 'running' }), runId), false);
  assert.equal(endedRun(Thread.shape.run.parse({ kind: 'idle' }), runId), false);

  // Its retry may still start the run, so it is not cancelled as an ended one.
  const uncertain = run({ kind: 'uncertain', operationId: crypto.randomUUID(), reason: 'unresolved' });
  assert.equal(endedRun(uncertain, runId), false);
});
