import assert from 'node:assert/strict';
import test from 'node:test';

import { ListModelsResponse, type ModelProvider } from '@cloud-swe/protocol';
import { Clock, Effect } from 'effect';

import { currentModels } from '../../src/account/current-models.ts';
import { ModelLists } from '../../src/account/model-lists.ts';
import { PROVIDERS } from '../../src/account/models.ts';
import { FAKE_KEYS, paying, TOKENS } from '../support/prompt-cache.ts';
import { callApi, type Json, printed } from '../support/rig.ts';
import { answerFetch, realFetch, testServer } from '../support/server.ts';

// What each provider's own list looks like, out of order, with models that no chat can run at.
const ANSWERS: Record<string, object> = {
  'api.anthropic.com/v1/models': {
    data: [
      { id: 'claude-haiku-5-5', created_at: '2026-10-07T18:00:00Z' },
      { id: 'claude-sonnet-5-6', created_at: '2026-12-21T00:00:00Z' },
      { id: 'made-next-year', created_at: '2027-12-21T00:00:00Z' },
    ],
  },
  'generativelanguage.googleapis.com/v1beta/models': {
    models: [
      'gemini-3.8-flash',
      'lyria-4',
      'gemini-4-neon',
      'gemini-robotics-er-2-preview',
      'deep-research-preview-04-2026',
    ].map((id) => ({ name: `models/${id}` })),
  },
  'api.openai.com/v1/models': {
    data: [
      { id: 'gpt-6.2-sol', created: 1_793_642_820 },
      { id: 'whisper-1', created: 1_677_532_384 },
      { id: 'gpt-4o', created: 1_715_367_049 },
      { id: 'gpt-6.3-astra', created: 1_796_595_975 },
    ],
  },
  'opencode.ai/inference/v1/models': {
    data: [
      { id: 'claude-haiku-5-5', release_date: '2026-10-07' },
      { id: 'deepseek-v4.1-flash-free', release_date: '2026-12-14' },
      { id: 'deepseek-v4.1-flash', release_date: '2026-12-14' },
      { id: 'kimi-k3' },
    ],
  },
  'opencode.ai/inference/go/v1/models': { data: [{ id: 'deepseek-v4.1-flash', release_date: '2026-12-14' }] },
};

const addressOf = ({ url }: Request) => `${new URL(url).hostname}${new URL(url).pathname}`;

test("GET /v1/models has each provider's own list for the key it has, as far as a chat can run at it", async () => {
  const asked: Request[] = [];

  await using server = await testServer({ ...FAKE_KEYS, ANTHROPIC_API_KEY: '' }, (request) => {
    asked.push(request);

    return Response.json(ANSWERS[addressOf(request)]);
  });

  const api = (path: string, method = 'GET', body?: Json) => callApi(server.url('/'), path, method, body);

  const list = async () => {
    const response = await api('/v1/models');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');

    return ListModelsResponse.parse(await response.json()).providers;
  };

  const listed = await list();
  assert.deepEqual(
    listed.map(({ provider, configured, models }) => [provider, configured, models.map(({ id }) => id)]),
    [
      ['anthropic', false, []],
      ['google', true, ['gemini-4-neon']],
      ['openai', true, ['gpt-6.3-astra', 'gpt-6.2-sol']],
      ['chatgpt', false, []],
      ['opencode', true, ['deepseek-v4.1-flash', 'claude-haiku-5-5', 'kimi-k3']],
      ['opencode-go', true, ['deepseek-v4.1-flash']],
    ],
  );
  assert.deepEqual(listed[2]?.models[1], {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    contextWindow: 272_000,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  });

  await list();
  assert.equal(asked.length, 4, 'the answers are kept');

  await api('/v1/credentials/models/anthropic', 'PUT', { key: 'first-key' });
  await list();
  await api('/v1/credentials/models/anthropic', 'PUT', { key: 'second-key' });
  assert.deepEqual(
    (await list())[0]?.models.map(({ id }) => id),
    ['claude-sonnet-5-6', 'claude-haiku-5-5'],
  );
  assert.deepEqual(
    asked.slice(4).map((request) => [addressOf(request), request.headers.get('x-api-key')]),
    [
      ['api.anthropic.com/v1/models', 'first-key'],
      ['api.anthropic.com/v1/models', 'second-key'],
    ],
    'another key may have other models',
  );
});

test('a provider that gives no list has the models it had, or else all that the server knows, and is asked again soon', async () => {
  let now = Date.UTC(2026, 0, 1);
  const clock = {
    ...Effect.runSync(Clock.Clock),
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
  };
  const lists = new ModelLists(paying(['anthropic']), (work) =>
    Effect.runPromise(Effect.provideService(work, Clock.Clock, clock)),
  );
  const ids = async (provider: ModelProvider) => (await lists.of(provider)).map(({ id }) => id);
  const known = currentModels(PROVIDERS.anthropic.getModels()).map(({ id }) => id);
  const own = ['claude-sonnet-5-6', 'claude-haiku-5-5'];
  let isDown = true;
  let asked = 0;

  answerFetch((request) => {
    asked++;

    return isDown
      ? Response.json({ error: 'detail-never-shown' }, { status: 503 })
      : Response.json(ANSWERS[addressOf(request)]);
  });

  try {
    const logs = await printed(async () => assert.deepEqual(await ids('anthropic'), known));
    assert.match(logs, /"Call failed","to":"anthropic","reason":"models","status":503/);
    assert.doesNotMatch(logs, /detail-never-shown|fake-key/);

    isDown = false;
    now += 20_000;
    assert.deepEqual(await ids('anthropic'), known, 'not asked again at once');
    now += 20_000;
    assert.deepEqual(await ids('anthropic'), own);

    isDown = true;
    now += 500_000;
    await ids('anthropic');
    assert.equal(asked, 2, 'its answer is kept for ten minutes');
    now += 200_000;
    assert.deepEqual(await ids('anthropic'), own);
    assert.equal(asked, 3);
    assert.deepEqual(await ids('google'), [], 'no key, no models');
    assert.equal(asked, 3);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a plan keeps its list when its token was renewed and OpenAI gives none, and another sign-in never sees it', async () => {
  let tokens = TOKENS;
  let isDown = false;
  const lists = new ModelLists({ modelCredential: () => tokens });
  const count = async () => (await lists.of('chatgpt')).length;
  answerFetch(() =>
    isDown
      ? new Response(null, { status: 503 })
      : Response.json({ models: [{ slug: 'gpt-6-luna', visibility: 'list' }] }),
  );

  try {
    assert.equal(await count(), 1);
    isDown = true;
    tokens = { ...TOKENS, access: 'renewed-token' };
    assert.equal(await count(), 1);
    tokens = { ...TOKENS, access: 'token-of-another', clientId: 'another-client' };
    assert.equal(await count(), currentModels(PROVIDERS.chatgpt.getModels()).length);
  } finally {
    globalThis.fetch = realFetch;
  }
});
