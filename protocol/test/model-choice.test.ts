/**
 * Path: protocol/test/model-choice.test.ts
 * Used by: bun run test.
 * Purpose: The model and effort a client may choose, and the ones it may not.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelCredentialParams } from '../src/credentials.ts';
import { CreateSessionRequest, MODEL_IDS, ModelProvider } from '../src/index.ts';

const id = crypto.randomUUID();

type Sent = { provider: string; id: string; effort?: string };

const accepts = (model: Sent) => CreateSessionRequest.safeParse({ operationId: id, model }).success;

test('a client picks any listed model of its own provider, at an effort from low to max', () => {
  for (const provider of ModelProvider.options) {
    for (const modelId of MODEL_IDS[provider]) assert.ok(accepts({ provider, id: modelId, effort: 'xhigh' }), modelId);
  }

  for (const model of [
    { provider: 'anthropic', id: 'claude-sonnet-5' },
    { provider: 'openai', id: 'claude-sonnet-5-6' },
    { provider: 'anthropic', id: 'gpt-6.2-sol' },
    { provider: 'mistral', id: 'claude-sonnet-5-6' },
    { provider: 'anthropic', id: 'claude-opus-5-6', effort: 'off' },
    { provider: 'google', id: 'gemini-helium', effort: 'minimal' },
  ])
    assert.equal(accepts(model), false, JSON.stringify(model));
});

test('each provider has its own credential route, and an unknown one has none', () => {
  for (const provider of ModelProvider.options) assert.ok(ModelCredentialParams.safeParse({ provider }).success);

  assert.equal(ModelCredentialParams.safeParse({ provider: 'mistral' }).success, false);
});
