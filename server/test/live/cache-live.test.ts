// Whether each provider reads a chat back from its prompt cache, by its own count. The other cache tests compare the bytes
// of requests, which says nothing of what a provider makes of them.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelProvider } from '@cloud-swe/protocol';
import type { Api, Model, Usage } from '@earendil-works/pi-ai';

import { PROVIDERS } from '../../src/account/models.ts';
import { RESERVE_TOKENS } from '../../src/harness/context.ts';
import { isResult } from '../../src/harness/entries.ts';
import { readAgain } from '../../src/harness/runner.ts';
import { transcriptOf } from '../support/fakes.ts';
import { type Answer, lifecycleRig } from '../support/lifecycle-rig.ts';
import { FAKE_KEYS, LABS } from '../support/prompt-cache.ts';
import { providers, type Said } from '../support/providers.ts';
import { call, runEnded, waitFor } from '../support/rig.ts';
import { realFetch } from '../support/server.ts';

const { ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, OPENCODE_API_KEY } = process.env;

// The cheapest model of each provider that a session can run on.
const MODELS: Record<ModelProvider, string> = {
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-helium',
  openai: 'gpt-6.2-sol',
};

function modelOf(provider: ModelProvider): Model<Api> {
  const model: Model<Api> | undefined = PROVIDERS[provider].getModels().find(({ id }) => id === MODELS[provider]);
  assert.ok(model);

  return model;
}

/** A request to the model, and what its provider counted. */
type Sent = { step: string; isSummary: boolean; usage: Usage };

const promptTokens = ({ input, cacheRead, cacheWrite }: Usage) => input + cacheRead + cacheWrite;

const EFFORT = 'the effort is changed';
const RESTART = 'the server is restarted';

// A summary keeps the newest messages up to 20,000 tokens, which it takes to be four characters each. These words are
// longer, so two messages of them leave something older to sum up in a chat that costs less.
const LONG_WORDS = 'responsibilities characteristics recommendations administration implementation '.repeat(520);

/** One chat, with its requests added to `sent` as they are answered. */
async function chatAt(provider: ModelProvider, keys: Record<string, string>, answer: Answer, sent: Sent[]) {
  const model = modelOf(provider);
  const { contextWindow } = model;
  const choice = { provider, id: model.id };

  await using rig = await lifecycleRig(keys);
  rig.setAnswer((body, request) => {
    // The window is made small only until the summary is asked for. pi-ai gives an answer the room that it thinks is left,
    // and takes these long words for five times what Gemini does: it left one token.
    model.contextWindow = contextWindow;

    return answer(body, request);
  });
  const { id } = await rig.create();
  await rig.update(id, { title: 'Named', model: { ...choice, effort: 'low' } });

  const transcript = () => transcriptOf(rig.store(id)).entries(rig.store(id).requireSession().conversationId);

  const say = async (step: string, text: string) => {
    await rig.accepted(await rig.submit(id, { text }));
    const { run } = await waitFor(() => rig.session(id), runEnded, 120_000);

    const all = transcript().flatMap((entry): Sent[] => {
      if (entry.kind === 'assistant') return [{ step, isSummary: false, usage: entry.message.usage }];

      return entry.kind === 'compaction' ? [{ step, isSummary: true, usage: entry.usage }] : [];
    });

    sent.push(...all.slice(sent.length));
    assert.equal(run.kind, 'completed', JSON.stringify(run));
  };

  await say('the first message', 'Reply with only: ready');
  for (const step of ['a long message', 'another long message'])
    await say(step, `Reply with only: ready. Ignore these words: ${LONG_WORDS}`);
  await say('a command', 'Run `echo hello` with your bash tool, once. Then reply with only: done');
  await say(
    'a rare tool',
    'Find the tool that lists your other sessions with `tool_search`, and call it once. Then reply with only: done',
  );
  await rig.update(id, { model: { ...choice, effort: 'medium' } });
  await say(EFFORT, 'Reply with only: ready');
  await rig.restart();
  await say(RESTART, 'Reply with only: ready');

  try {
    const last = sent.at(-1);
    assert.ok(last);
    model.contextWindow = RESERVE_TOKENS + promptTokens(last.usage) - 500;
    await say('a summary', 'Reply with only: ready');
  } finally {
    model.contextWindow = contextWindow;
  }

  await say('the last message', 'Reply with only: ready');

  const called = transcript().flatMap((entry) => (isResult(entry) ? [entry.result.toolName] : []));
  assert.ok(called.includes('bash') && called.includes('tool_search') && called.includes('thread_list'), `${called}`);
  assert.equal(sent.filter(({ isSummary }) => isSummary).length, 1);
}

/**
 * The requests whose provider read the one before again, though it should have had it in its cache. A summary is also one
 * when the first answer was none: it is asked for again over a text, and only the second is kept.
 */
const lost = (provider: ModelProvider, sent: readonly Sent[]) =>
  sent.filter(({ step, usage }, at) => {
    const before = sent[at - 1];

    // The chat begins with the summary from here on.
    if (!before || before.isSummary) return false;
    // Gemini takes no other effort in the middle of a chat.
    if (provider === 'google' && step === EFFORT && before.step !== EFFORT) return false;

    return promptTokens(before.usage) - usage.cacheRead > readAgain(modelOf(provider).api);
  });

const passOn =
  (more: Record<string, string> = {}, url?: string): Answer =>
  (body, request) =>
    realFetch(url ?? request.url, {
      method: request.method,
      headers: { ...Object.fromEntries(request.headers), ...more },
      body,
      signal: request.signal,
    });

const keyOf = (provider: ModelProvider, key = '') => ({ [LABS[provider].setting]: key });

// `bun run test` passes a key to the tests only when its flag is on.
const LIVE = [
  { name: 'Anthropic', provider: 'anthropic', key: ANTHROPIC_API_KEY, keys: keyOf('anthropic', ANTHROPIC_API_KEY) },
  { name: 'Google', provider: 'google', key: GEMINI_API_KEY, keys: keyOf('google', GEMINI_API_KEY) },
  { name: 'OpenAI', provider: 'openai', key: OPENAI_API_KEY, keys: keyOf('openai', OPENAI_API_KEY) },
  {
    // The server knows nothing of OpenCode: its requests to OpenAI are sent there instead.
    name: 'OpenAI through OpenCode',
    provider: 'openai',
    key: OPENCODE_API_KEY,
    keys: FAKE_KEYS,
    answer: passOn(
      { authorization: `Bearer ${OPENCODE_API_KEY}`, 'x-opencode-session': crypto.randomUUID() },
      'https://opencode.ai/inference/openai/v1/responses',
    ),
  },
] as const;

for (const { name, provider, key, keys, ...more } of LIVE)
  test(`${name} reads each request of a chat back from its cache`, { skip: !key, timeout: 600_000 }, async () => {
    const sent: Sent[] = [];

    try {
      await chatAt(provider, keys, 'answer' in more ? more.answer : passOn(), sent);
    } finally {
      console.log(`${name}, ${MODELS[provider]}, tokens`);
      console.table(
        sent.map(({ step, isSummary, usage }) => ({
          request: isSummary ? 'the summary itself' : step,
          prompt: promptTokens(usage),
          cached: usage.cacheRead,
          new: usage.input + usage.cacheWrite,
          cost: `$${usage.cost.total.toFixed(4)}`,
        })),
      );
      console.log(`$${sent.reduce((sum, { usage }) => sum + usage.cost.total, 0).toFixed(4)} in all`);
    }

    assert.ok(
      sent
        .slice(1)
        .every(({ isSummary, usage }) => isSummary || promptTokens(usage) > readAgain(modelOf(provider).api)),
      'the chat is too short to tell',
    );
    assert.deepEqual(
      lost(provider, sent).map(({ step }) => step),
      [],
    );
  });

for (const provider of ModelProvider.options)
  test(`the same chat with a scripted ${provider} shows the one request that was not in the cache`, async () => {
    const ready = { text: 'ready' };

    const script: Said[] = [
      ready,
      ready,
      ready,
      { calls: [call('bash', { command: 'echo hello' })] },
      ready,
      { calls: [call('tool_search', { query: 'list other sessions' })] },
      { calls: [call('tool_call', { tool: 'thread_list', arguments: {} })] },
      ready,
      ready,
      { ...ready, cached: 0 },
      { text: '## Goal\nBe ready.\n\n## Next Steps\n1. Wait.' },
      ready,
      ready,
    ];

    const sent: Sent[] = [];
    const world = providers(...script);
    await chatAt(provider, FAKE_KEYS, world.answer, sent);

    assert.deepEqual(world.refused, []);
    assert.equal(sent.length, script.length);
    assert.deepEqual(
      lost(provider, sent).map(({ step }) => step),
      [RESTART],
    );
  });
