import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelProvider } from '@cloud-swe/protocol';
import { ModelCredentialStatus } from '@cloud-swe/protocol/credentials';

import { configuredModel, nearestEffort, refusedChoice } from '../../src/account/models.ts';
import { sandboxDiskKey } from '../../src/db/vault.ts';
import { SETTINGS } from '../../src/env.ts';
import { callApi, type Json, refusal, storedText } from '../support/rig.ts';
import { settings, type TestServer, testServer } from '../support/server.ts';

const keyPath = (provider: string) => `/v1/credentials/models/${provider}`;

const call = (server: TestServer, path: string, method = 'GET', body?: Json) =>
  callApi(server.url('/'), path, method, body);

test("a provider's key rotates, survives a restart, and once deleted doesn't fall back to the server's own", async () => {
  await using server = await testServer({ ANTHROPIC_API_KEY: 'server-key-anthropic', GEMINI_API_KEY: ' ' });

  const status = async (provider: string, method = 'GET', body?: Json) => {
    const response = await call(server, keyPath(provider), method, body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');

    return ModelCredentialStatus.parse(await response.json()).source;
  };

  const key = (provider: ModelProvider) => server.services().credentials.modelCredential(provider)?.key;
  // ChatGPT is signed in to instead: server/test/account/chatgpt.test.ts.
  const withKeys = ModelProvider.options.filter((provider) => provider !== 'chatgpt');

  assert.equal((await fetch(server.url(keyPath('anthropic')))).status, 401);
  assert.equal(await status('anthropic'), 'server');
  assert.equal(await status('google'), 'none', 'a blank setting is no key');
  assert.equal((await call(server, keyPath('openai'), 'PUT', { key: ' ' })).status, 400);
  const unknown = await call(server, keyPath('mistral'));
  assert.deepEqual(await refusal(unknown), { status: 400, code: 'unsupported_provider' });

  for (const provider of withKeys) {
    assert.equal(await status(provider, 'PUT', { key: `first-${provider}` }), 'client');
    assert.equal(await status(provider, 'PUT', { key: ` client-key-${provider} ` }), 'client');
  }

  await server.restart();

  for (const provider of withKeys) assert.equal(key(provider), `client-key-${provider}`);

  assert.equal(await status('anthropic', 'DELETE'), 'disabled');
  await server.restart();
  assert.equal(await status('anthropic'), 'disabled');
  assert.equal(key('anthropic'), undefined);
  assert.equal(key('openai'), 'client-key-openai', "another provider's key is left alone");

  const stored = await storedText(server.dataDir);
  assert.ok(stored.includes('model:openai'), 'the scan reads the stored rows');
  assert.equal(/client-key-|first-/.test(stored), false);
});

test('a chat runs only at a model that the server knows, and at an effort that it takes', async () => {
  const carbon = { provider: 'google', id: 'gemini-4-carbon' } as const;
  assert.equal(refusedChoice(carbon), undefined);
  assert.equal(refusedChoice({ ...carbon, effort: 'high' }), undefined);
  assert.equal(refusedChoice({ ...carbon, effort: 'max' }), 'invalid_request');
  assert.equal(refusedChoice({ ...carbon, provider: 'openai' }), 'unknown_model');
  // It can't think, so no effort fits it.
  assert.equal(refusedChoice({ provider: 'openai', id: 'gpt-4o' }), 'unknown_model');
  // OpenCode answers only its own program for it.
  assert.equal(refusedChoice({ provider: 'opencode', id: 'deepseek-v4.1-flash-free' }), 'unknown_model');
  assert.equal(nearestEffort(carbon, 'max'), 'high');
  assert.equal(nearestEffort(carbon, 'medium'), 'medium');
  assert.equal(nearestEffort({ provider: 'opencode-go', id: 'deepseek-v4.1-flash' }, 'medium'), 'high');
  assert.deepEqual(configuredModel('gpt-6.2-sol'), { provider: 'openai', id: 'gpt-6.2-sol' });
  assert.equal(configuredModel('gpt-1'), undefined);

  await using server = await testServer({ MODEL_ID: '' });
  const opus = { provider: 'anthropic', id: 'claude-opus-5-6' };
  assert.deepEqual(server.services().env.MODEL_ID, opus, 'without the setting, a chat that names no model gets Opus');
  const unknown = { operationId: crypto.randomUUID(), model: { ...opus, id: 'claude-1' } };
  const refused = await call(server, '/v1/sessions', 'POST', unknown);
  assert.deepEqual(await refusal(refused), { status: 400, code: 'unknown_model' });
});

test("the server's own keys are all among the values that nothing it passes on may hold", async () => {
  const names = SETTINGS.filter((name) => /_(?:KEY|SECRET|TOKEN)$/.test(name));
  const own = { ...Object.fromEntries(names.map((name) => [name, `planted ${name}`])), ...settings };
  await using server = await testServer(own);
  const known = server.services().credentials.secrets();

  assert.deepEqual(
    names.filter((name) => !known.includes(String(Reflect.get(own, name)))),
    [],
  );
  assert.ok(known.includes(sandboxDiskKey(settings.MASTER_KEY)), "the sandbox server's disk key");
});
