import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

import { threadTools } from '../../src/harness/orchestrator.ts';
import { defineTool } from '../../src/harness/tools.ts';
import { sessionModels } from '../../src/sessions/pi-models.ts';
import { noImages, noThreads } from '../support/fakes.ts';
import { realPng } from '../support/images.ts';
import { PAYERS, paying } from '../support/prompt-cache.ts';
import { providers, type Said } from '../support/providers.ts';
import { call } from '../support/rig.ts';
import { runnerRig } from '../support/runner-rig.ts';
import { answerFetch, realFetch } from '../support/server.ts';

const words = (count: number) => 'word '.repeat(count);

/** A chat whose model is one of the real providers' doubles, with a tool that can change it. */
async function chat(script: Said[], keys: readonly ModelProvider[] = ModelProvider.options) {
  const world = providers(...script);
  answerFetch(world.outbound);

  const look = defineTool({
    name: 'look',
    description: 'Looks at something',
    parameters: z.object({
      at: z.string(),
      next: ModelProvider.optional(),
      notes: z.string().optional(),
    }),
    execute: async ({ at, next }) => {
      if (next) rig.switchTo(next);
      if (at === 'nothing') return { output: 'saw nothing', isError: true };

      if (at === 'picture')
        return {
          output: [
            { type: 'text', text: 'saw picture' },
            { type: 'image', data: realPng(8, 8, [220, 20, 20]).toString('base64'), mimeType: 'image/png' },
          ],
        };

      return { output: `saw ${at}` };
    },
  });

  const models = sessionModels(paying(keys), noImages);

  const tools = [look];
  const runner = await runnerRig(tools, { models });
  tools.push(...threadTools({ ...runner, threads: noThreads }));

  const rig = {
    ...runner,
    ...world,
    switchTo: (provider: ModelProvider) => runner.transcript.setModel(runner.conversationId, PAYERS[provider].model),
    /** Sends a message and waits for the end of its run, which is what its status then says. */
    ask: async (text: string) => {
      const { operationId } = runner.send(text);
      await runner.idle();

      return runner.input(operationId);
    },
    async [Symbol.asyncDispose]() {
      await runner[Symbol.asyncDispose]();
      globalThis.fetch = realFetch;
    },
  };

  return rig;
}

const lookUp = (search: string) => call('thread_read', { search });
const look = (at: string, more: { next?: ModelProvider; notes?: string } = {}) => call('look', { at, ...more });

test('a chat moves between Claude, Gemini and GPT and keeps its calls, results, pictures and summary', async () => {
  await using rig = await chat([
    { thinking: 'Claude thinks', text: 'Two at once', calls: [look('one'), look('nothing')] },
    { text: 'Claude is done' },
    { thinking: 'Gemini thinks', calls: [look('picture'), look('two')] },
    { text: 'Gemini is done' },
    { thinking: 'GPT thinks', calls: [look('three'), look('four')] },
    { text: 'GPT is done' },
    { thinking: 'Claude thinks again', calls: [look('five')] },
    { text: 'Claude is done again' },
    { text: 'The summary' },
    { calls: [look('six'), lookUp('saw three')] },
    { text: 'All done' },
    { calls: [lookUp('saw two')] },
    { text: 'Found it' },
  ]);

  assert.equal((await rig.ask(`First ${words(40_000)}`))?.status, 'done');

  for (const provider of ['google', 'openai', 'anthropic'] as const) {
    rig.switchTo(provider);
    assert.equal((await rig.ask(`Now ${provider} ${words(20_000)}`))?.status, 'done', rig.refused.join());
  }

  const seen = ['saw one', 'saw nothing', 'saw picture', 'saw two', 'saw three', 'saw four', 'saw five'];
  assert.deepEqual(rig.asked.at(-1)?.results, seen);
  assert.equal(rig.asked.at(-1)?.images, 1);

  // Each model gets its own thinking again and nobody else's.
  for (const { provider, body } of rig.asked)
    for (const [thinker, thought] of [
      ['anthropic', 'Claude thinks'],
      ['google', 'Gemini thinks'],
      ['openai', 'GPT thinks'],
    ])
      assert.ok(provider === thinker || !body.includes(thought ?? ''), `${provider} got the thinking of ${thinker}`);

  assert.match(rig.asked.at(-1)?.body ?? '', /Claude thinks"/);

  // Gemini writes a summary, and goes on from it.
  rig.switchTo('google');
  rig.shrink(130_000);
  assert.equal((await rig.ask('After the summary'))?.status, 'done', rig.refused.join());
  rig.shrink(Infinity);
  assert.match(rig.asked.at(-1)?.body ?? '', /The summary/);
  const [six, three] = rig.asked.at(-1)?.results.slice(-2) ?? [];
  assert.equal(six, 'saw six');
  // What one model's summary left out, and another model's call said, is still there to look up.
  assert.match(three ?? '', /result of look: saw three/);

  rig.switchTo('anthropic');
  assert.equal((await rig.ask('And before that?'))?.status, 'done', rig.refused.join());
  assert.match(rig.asked.at(-1)?.results.at(-1) ?? '', /result of look: saw two/);
  assert.deepEqual(rig.refused, []);
});

test('the model can change between a tool call and the next request, whoever made the call', async () => {
  await using rig = await chat([
    { thinking: 'Claude thinks', calls: [look('one', { next: 'google' }), look('two')] },
    { thinking: 'Gemini thinks', calls: [look('three', { next: 'openai' }), call('default_api:look', { at: 'four' })] },
    { thinking: 'GPT thinks', calls: [look('five', { next: 'google' }), look('six')] },
    { calls: [look('seven', { next: 'anthropic' })] },
    { text: 'Done' },
  ]);

  assert.equal((await rig.ask('Look around'))?.status, 'done', rig.refused.join());

  assert.deepEqual(
    rig.asked.map(({ provider }) => provider),
    ['anthropic', 'google', 'openai', 'google', 'anthropic'],
  );

  assert.equal(rig.asked.at(-1)?.results.length, 7);
});

test('a chat moves between those who sell the same model, and none gets what another has signed', async () => {
  const order = ['openai', 'chatgpt', 'opencode', 'openai', 'opencode-go', 'anthropic', 'chatgpt'] as const;
  await using rig = await chat([
    ...order.map((_, at) => ({
      thinking: `Thought ${at}`,
      calls: [look(`${at}`, { next: order[at + 1] })],
    })),
    { text: 'Done' },
  ]);

  rig.switchTo(order[0]);
  assert.equal((await rig.ask('Look around'))?.status, 'done', rig.refused.join());
  assert.deepEqual(rig.refused, []);
  assert.deepEqual(
    rig.asked.map(({ provider }) => provider),
    [...order, 'chatgpt'],
  );
  assert.equal(rig.asked.at(-1)?.results.length, order.length);

  // Each gets back what it signed itself.
  const [, , , again] = rig.asked;
  assert.match(again?.body ?? '', /Thought 0/);
  assert.doesNotMatch(again?.body ?? '', /Thought [12]/);
  assert.match(rig.asked.at(-1)?.body ?? '', /Thought 1.*Thought 6/);
});

test('a chat too long for the model it moves to is summarized by that model first', async () => {
  // Nothing here is a tool result, which a summary shortens anyway.
  await using rig = await chat([
    { calls: [look('one', { notes: words(70_000) })] },
    { text: 'Noted' },
    { text: 'Newest' },
    { text: 'The summary' },
    { text: 'Going on' },
  ]);

  await rig.ask(`Keep this in mind: ${words(100_000)}`);
  await rig.ask(`And this: ${words(20_000)}`);
  rig.switchTo('openai');
  assert.equal((await rig.ask('Go on'))?.status, 'done', rig.refused.join());

  const [, , long, summary, answer] = rig.asked;
  assert.ok(long && long.tokens > 370_000, `${long?.tokens} tokens`);
  assert.deepEqual([summary?.provider, answer?.provider], ['openai', 'openai']);
  // The long parts are shortened, and the short ones are still there in full.
  assert.match(summary?.body ?? '', /Keep this in mind.*more characters truncated.*Noted/);
  assert.match(answer?.body ?? '', /The summary.*And this.*Newest/);
  assert.deepEqual(rig.refused, []);
});

test('a run whose new model has no key fails and says so, and goes on with the old one', async () => {
  await using rig = await chat([{ calls: [look('one', { next: 'google' })] }, { text: 'Back again' }], ['anthropic']);

  const failed = await rig.ask('Look');
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.error?.code, 'auth');
  assert.match(failed?.error?.message ?? '', /no key/);

  rig.switchTo('anthropic');
  assert.equal((await rig.ask('Go on'))?.status, 'done');
  assert.deepEqual(rig.asked.at(-1)?.results, ['saw one']);
});
