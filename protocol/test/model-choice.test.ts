/**
 * Path: protocol/test/model-choice.test.ts
 * Used by: bun run test.
 * Purpose: The model and effort a client may choose, and the ones it may not.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionRequest, MODEL_IDS } from '../src/index.ts';

const id = crypto.randomUUID();

test('a client picks one of the three models and an effort from low to max', () => {
  for (const modelId of MODEL_IDS) {
    const model = { provider: 'anthropic', id: modelId, effort: 'xhigh' };
    assert.ok(CreateSessionRequest.safeParse({ operationId: id, model }).success);
  }

  for (const model of [
    { provider: 'anthropic', id: 'claude-sonnet-5' },
    { provider: 'openai', id: 'claude-sonnet-5-5' },
    { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'off' },
    { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'minimal' },
  ]) {
    assert.equal(CreateSessionRequest.safeParse({ operationId: id, model }).success, false, JSON.stringify(model));
  }
});
