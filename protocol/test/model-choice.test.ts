import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelCredentialParams } from '../src/credentials.ts';
import { CreateSessionRequest, ModelProvider } from '../src/index.ts';

const id = crypto.randomUUID();

type Sent = { provider: string; id: string; effort?: string };

const accepts = (model: Sent) => CreateSessionRequest.safeParse({ operationId: id, model }).success;

test('a client picks a model of a provider by its ID, at an effort from low to max', () => {
  for (const provider of ModelProvider.options)
    assert.ok(accepts({ provider, id: 'made-next-year', effort: 'xhigh' }), provider);

  for (const model of [
    { provider: 'anthropic', id: '' },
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
