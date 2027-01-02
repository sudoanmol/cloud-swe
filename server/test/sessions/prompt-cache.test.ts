// The prompt cache comes before every other saving. A provider keeps a request from its first byte on, so one byte that
// changes in the tools, the system prompt or an old message makes the whole chat be paid for again. Each request must
// begin with the one before it, whatever happens in between. `MAY_START_ANEW` names the only exceptions: adding one needs a
// decision and a reason why it can't be avoided.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

import { effortsOf, PROVIDERS } from '../../src/account/models.ts';
import type { RunModel } from '../../src/harness/store.ts';
import { defineTool } from '../../src/harness/tools.ts';
import { sessionModels } from '../../src/sessions/pi-models.ts';
import { baseRepo, noImages } from '../support/fakes.ts';
import { realPng } from '../support/images.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { breaksAt, FAKE_KEYS, PAYERS, paying, takesEffort, TOKENS } from '../support/prompt-cache.ts';
import { isSubagents } from '../support/provider-request.ts';
import { answering, type Asked, type Said } from '../support/providers.ts';
import { type Call, call, printed, waitFor } from '../support/rig.ts';
import { runnerRig } from '../support/runner-rig.ts';
import { answerFetch, realFetch } from '../support/server.ts';

const MAY_START_ANEW = {
  'a summary': 'it takes the place of the messages before it',
  'old output is shortened': 'only once the provider has forgotten the chat, so that all of it is written again anyway',
  'another model': 'each model has a cache of its own',
  'the effort is changed at a model that takes no change of it': 'it comes before all else in the prompt there',
  'a deploy changes a tool or the system prompt': 'they come first, so every open chat is written again, once',
  // Tested by itself, on many images: server/test/attachments/tool-images.test.ts.
  'old images are left out': 'a request holds only so many bytes of them, and enough go at once to keep this rare',
};

const effortChange = (model: RunModel) =>
  takesEffort(model) ? 'the effort is changed' : 'the effort is changed at a model that takes no change of it';

const words = (count: number) => 'word '.repeat(count);

/** The requests of one chat, each with what had happened before it. */
function chatLog() {
  const log: (Asked & { step: string })[] = [];

  return {
    log,
    /** Every step sent something, and only the ones that may do so started anew. */
    check(steps: readonly string[]) {
      for (const step of steps)
        assert.ok(
          log.some((one) => one.step === step),
          `nothing was sent after: ${step}`,
        );

      const anew = log.flatMap((asked, index) => {
        const before = log[index - 1];
        const broken = before && breaksAt(before, asked);

        return broken === undefined ? [] : [{ ...asked, broken }];
      });

      const wrong = anew.filter(({ step }) => !Object.hasOwn(MAY_START_ANEW, step));
      assert.deepEqual(
        wrong.map(({ model, step, broken }) => `${model}, ${step}: ${broken}`),
        [],
      );

      return anew.map(({ step }) => step);
    },
  };
}

for (const provider of ModelProvider.options)
  test(`whatever happens in a chat, each request to ${provider} begins with the one before it`, async () => {
    const { model } = PAYERS[provider];
    const chat = chatLog();
    const steps: string[] = [];
    const script: Call[][] = [];
    let step = '';
    let held: Promise<void> | undefined;
    const subagent = Promise.withResolvers<void>();

    const world = answering(async (asked): Promise<Said> => {
      if (isSubagents(asked.body)) {
        await subagent.promise;

        return { text: 'The answer is 42' };
      }

      chat.log.push({ step, ...asked });
      const calls = script.shift() ?? [];
      await held;

      return { thinking: `Thought ${chat.log.length}`, text: `Answer ${chat.log.length}`, calls };
    });

    const remote = mcpServer();
    await using rig = await lifecycleRig({ ...FAKE_KEYS, FIRECRAWL_API_KEY: 'fake-key', COMMAND_RECONCILE_MS: '300' });
    await rig.services().credentials.signIn(TOKENS);
    rig.setAnswer(world.answer);

    /** What comes next. Its requests are told apart by its name. */
    const next = (name: string) => {
      steps.push(name);
      step = name;
    };

    /** Sends a message, whose run makes these calls one answer after the other. */
    const run = async (name: string, ...calls: Call[][]) => {
      next(name);
      script.push(...calls);
      await rig.run(id, `Now: ${name}`);
    };

    await rig.api('/v1/environments/dev', {}, 'PUT');
    const { id } = await rig.create('dev');
    await rig.update(id, { title: 'Named', model });
    const bash = (command: string, more = {}) => call('bash', { command, ...more });

    await run('the first message', [bash('echo one'), bash('echo two; exit 3')], [bash('echo three')]);
    await run('a picture is read', [
      bash(`echo ${realPng(8, 8, [220, 20, 20]).toString('base64')} | base64 -d > a.png`),
    ]);
    await run('a picture is looked at', [call('read', { path: 'a.png' })]);

    rig.store(id).saveRepos(baseRepo('https://github.com/octo/app', 'app'));
    await run('a repository with an AGENTS.md', [
      bash(
        'mkdir -p app/web && cd app && git init -q && echo "Use tabs." > AGENTS.md && echo "No CSS." > web/AGENTS.md',
      ),
    ]);
    await run('a file in it is read', [call('read', { path: 'app/AGENTS.md' })], [bash('ls app/web')]);
    await run('AGENTS.md is edited', [
      call('edit', { path: 'app/AGENTS.md', edits: [{ oldText: 'tabs', newText: 'spaces' }] }),
    ]);

    await mkdir(join(rig.dataDir, 'skills/tidy'), { recursive: true });
    await writeFile(join(rig.dataDir, 'skills/tidy/SKILL.md'), '---\nname: tidy\ndescription: Tidies up\n---\nTidy.\n');
    await run('a skill is added', [call('skill', { name: 'tidy' })]);

    const servers = (method: string, action = '', body = {}) =>
      rig.api(`/v1/mcp/servers/tracker${action}`, body, method);
    assert.equal((await servers('PUT', '', { url: remote.url })).status, 200);
    await run(
      'an MCP server is added',
      [call('tool_search', { query: 'create issue' })],
      [call('tool_call', { server: 'tracker', tool: 'echo', arguments: { text: 'a' } })],
    );
    await remote[Symbol.asyncDispose]();
    await servers('POST', '/test');
    await run('an MCP server is offline', [
      call('tool_call', { server: 'tracker', tool: 'echo', arguments: { text: 'b' } }),
    ]);
    await servers('DELETE');
    await run('the MCP server is removed', [bash('true')]);
    await using firecrawl = mcpServer({ extra: 'firecrawl_search' });
    await servers('PUT', '', { url: firecrawl.url });
    await servers('POST', '/test');
    await run("Firecrawl's own MCP server is added", [bash('true')]);

    await run(
      'a rare tool is found and called',
      [call('tool_search', { query: 'other sessions' })],
      [call('thread_list')],
    );

    await run('the agent sets a variable', [call('set_environment_variable', { name: 'PLACE', value: 'here' })]);
    await rig.api('/v1/environments/dev/variables/OTHER', { value: 'there' }, 'PUT');
    await run('the person sets a variable', [bash('true')]);

    next('a subagent works');
    script.push([
      call('delegate_task', { title: 'Find it', task: 'What is the answer?', isolation: 'shared', wait: false }),
    ]);
    await rig.accepted(await rig.submit(id, { text: 'Ask somebody' }));
    await waitFor(
      () => rig.session(id),
      ({ run }) => run.kind === 'waiting',
    );
    next('a subagent reports');
    subagent.resolve();
    await waitFor(() => chat.log.some(({ body }) => body.includes('The answer is 42')), Boolean);
    await rig.settled(id);

    next('a background command ends');
    script.push([bash('sleep 2; echo built', { wait: 1 })]);
    await rig.accepted(await rig.send(id, 'Build it', undefined, []));
    await waitFor(() => chat.log.some(({ body }) => body.includes('Your background command')), Boolean);
    await rig.settled(id);

    next('a message while a run goes on');
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    script.push([bash('echo busy')]);
    const { length } = chat.log;
    await rig.accepted(await rig.submit(id, { text: 'Work' }));
    await waitFor(() => chat.log.length > length, Boolean);
    await rig.accepted(await rig.submit(id, { text: 'And also this', mode: 'steer' }));
    gate.resolve();
    held = undefined;
    await rig.settled(id);

    next('a run is stopped');
    const never = Promise.withResolvers<void>();
    held = never.promise;
    const { length: before } = chat.log;
    const { runId } = await rig.accepted(await rig.submit(id, { text: 'Never mind' }));
    await waitFor(() => chat.log.length > before, Boolean);
    await rig.cancelled(await rig.cancel(id, runId));
    await rig.settled(id);
    never.resolve();
    held = undefined;
    await run('it goes on after a stop', [bash('true')]);

    await rig.restart();
    await run('the server is restarted', [bash('true')]);

    const change = effortChange(model);
    await rig.update(id, { model: { ...model, effort: 'low' } });
    await run(change, [bash('true')]);
    await rig.update(id, { model });
    await run(change, [bash('true')]);

    assert.deepEqual(world.refused, []);
    assert.deepEqual(chat.check(steps), takesEffort(model) ? [] : [change, change]);
  });

const LostCache = z.object({ model: z.string(), expected: z.number(), cached: z.number() });

/**
 * A chat with no server or sandbox around it, and a tool that says a lot. `run` sends a message and waits for the end.
 * Each answer also is what `more` has at that time.
 * `warned` holds what the server said of a lost cache, by step.
 */
async function shortChat(model: RunModel, more: Said = {}) {
  const chat = chatLog();
  const warned: { step: string; model: string; expected: number; cached: number }[] = [];
  let step = '';
  let calls: Call[] = [];

  const world = answering((asked): Said => {
    chat.log.push({ step, ...asked });
    const said = { thinking: `Thought ${chat.log.length}`, text: 'Done', calls, ...more };
    calls = [];

    return said;
  });

  answerFetch(world.outbound);

  const search = defineTool({
    name: 'web_search',
    description: 'Says a lot',
    parameters: z.object({ at: z.number() }),
    execute: ({ at }) => ({ output: `${at}\n${`${words(20)}\n`.repeat(300)}` }),
  });

  const models = sessionModels(paying(), noImages);
  const rig = await runnerRig([search], { models });
  // oxlint-disable-next-line tests/no-wall-clock -- aligns TestClock with real timestamps on fake provider responses
  await rig.pass(Date.now());
  rig.transcript.setModel(rig.conversationId, model);

  return {
    ...rig,
    ...chat,
    refused: world.refused,
    warned,
    run: async (name: string, asked: Call[] = []) => {
      step = name;
      calls = asked;

      const logs = await printed(async () => {
        rig.send(`Now: ${name} ${words(3500)}`);
        await rig.idle();
      });

      const lost = logs.split('\n').find((line) => line.includes('"Prompt cache lost"'));
      // It is printed in quotes.
      if (lost) warned.push({ step: name, ...LostCache.parse(JSON.parse(lost.slice(1, -1))) });
    },
    async [Symbol.asyncDispose]() {
      await rig[Symbol.asyncDispose]();
      globalThis.fetch = realFetch;
    },
  };
}

for (const provider of ModelProvider.options)
  test(`only the steps that may start a new prompt at ${provider} do so, and only at the others is a lost cache logged`, async () => {
    const { model, other, keepsMs } = PAYERS[provider];
    // It never has anything in its cache.
    await using chat = await shortChat(model, { cached: 0 });
    await chat.run(
      'the first message',
      Array.from({ length: 8 }, (_, at) => call('web_search', { at })),
    );
    await chat.pass(keepsMs - 60_000);
    await chat.run('the next one, just in time');
    await chat.pass(keepsMs + 60_000);
    await chat.run('old output is shortened');
    await chat.run('the one after that');
    await chat.pass(keepsMs + 60_000);
    await chat.run('a long pause, with nothing left to shorten');

    chat.shrink(40_000);
    await chat.run('a summary');
    // The one that tells the chat as text is no part of it. The one before, over the chat itself, begins with it.
    chat.log.splice(-2, 1);
    chat.shrink(Infinity);
    await chat.run('the one after the summary');

    chat.transcript.setModel(chat.conversationId, { ...model, id: other });
    await chat.run('another model');
    await chat.run('the last one');

    const anew = ['old output is shortened', 'a summary', 'another model'];
    assert.deepEqual(chat.refused, []);
    assert.deepEqual(chat.check(anew), anew);
    assert.deepEqual(
      chat.warned.map(({ step }) => step),
      [
        'the first message',
        'the next one, just in time',
        'the one after that',
        'a summary',
        'the one after the summary',
        'the last one',
      ],
    );
    assert.deepEqual(chat.warned[0], {
      step: 'the first message',
      model: model.id,
      expected: chat.log[0]?.tokens,
      cached: 0,
    });
  });

test('a cache that is lost on purpose is not logged', async () => {
  const { model } = PAYERS.anthropic;
  await using chat = await shortChat(model, { cached: 0 });
  await chat.run(
    'the first message',
    Array.from({ length: 8 }, (_, at) => call('web_search', { at })),
  );
  const { transcript, store, conversationId } = chat;
  const upto = transcript.entries(conversationId).at(-1)?.id ?? 0;
  await chat.run('the next one');
  chat.shrink(100_000);
  await chat.run('old output is shortened, which spares the chat a summary');
  chat.shrink(Infinity);
  await chat.run('the one after that');

  const fork = transcript.createConversation(model, { conversation: conversationId, upto });
  store.saveSession({ ...store.requireSession(), conversationId: fork });
  await chat.run('the person went back');
  assert.deepEqual(
    chat.warned.map(({ step }) => step),
    ['the first message', 'the next one', 'the one after that'],
  );
});

test('the cache of a model that Claude Fable falls back to is one of its own', async () => {
  const more: Said = { cached: 0 };
  await using chat = await shortChat({ ...PAYERS.anthropic.model, id: 'claude-fable-5-2' }, more);
  await chat.run('the first message');
  more.by = 'claude-opus-5';
  await chat.run('it falls back');
  await chat.run('it falls back again');
  more.by = undefined;
  await chat.run('it answers itself');
  assert.deepEqual(
    chat.warned.map(({ step, model }) => [step, model]),
    [['it falls back again', 'claude-opus-5']],
  );
});

// Every model that an account may offer, because what one can do in the middle of a chat is in pi-ai's catalog, and one of
// a lab doesn't stand for the others.
for (const provider of ModelProvider.options)
  for (const listed of PROVIDERS[provider].getModels())
    test(`a chat at ${listed.id} of ${provider} keeps its cache over a call, a restart${takesEffort({ provider, id: listed.id }) ? ' and a change of effort' : ''}`, async () => {
      const [least = 'low', ...more] = effortsOf(listed);
      const most = more.at(-1) ?? least;
      const model: RunModel = { provider, id: listed.id, effort: most };
      const change = effortChange(model);
      await using chat = await shortChat(model);
      await chat.run('a call', [call('web_search', { at: 1 })]);
      chat.transcript.setModel(chat.conversationId, { ...model, effort: least });
      await chat.run(change);
      chat.transcript.setModel(chat.conversationId, model);
      await chat.run(change);
      await chat.restart();
      await chat.run('a restart');

      assert.deepEqual(chat.refused, []);
      assert.deepEqual(
        chat.check(['a call', change, 'a restart']),
        takesEffort(model) || least === most ? [] : [change, change],
      );
      assert.deepEqual(chat.warned, []);
    });

// The tests above believe pi-ai's catalog. If an upgrade dropped it there, each change of effort would pay for the whole
// chat again, and they would call that right.
test('the main models take a change of effort in the middle of a chat', () => {
  const claude = ['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-haiku-5-5'];
  const main: Partial<Record<ModelProvider, string[]>> = {
    anthropic: claude,
    openai: ['gpt-6.3-astra', 'gpt-6.2-sol'],
    opencode: claude,
    'opencode-go': ['claude-haiku-5-5'],
  };

  for (const provider of ModelProvider.options)
    for (const id of main[provider] ?? []) assert.ok(takesEffort({ provider, id }), `${id} of ${provider}`);
});

/**
 * Claude signs its thinking for the prompt it had. After a deploy that rewords a tool, the thinking of every open chat no
 * longer fits, and by default Anthropic refuses the request with status 400. `drop_block` has it leave that thinking out.
 * pi-ai asks for it at the models that take a change of effort. Some of the older ones refuse it.
 */
test('a chat with thinking in it goes on after a deploy that rewords a tool', async () => {
  const world = answering(({ body }): Said => ({ thinking: 'Hm', text: `Done ${body.length}` }));
  answerFetch(world.outbound);

  try {
    const models = PROVIDERS.anthropic.getModels().filter(({ id }) => takesEffort({ provider: 'anthropic', id }));
    assert.ok(models.length > 0);

    for (const { id } of models) {
      const tool = { name: 'look', description: 'Looks', parameters: z.object({}), execute: () => ({ output: '' }) };
      const tools = [defineTool(tool)];
      await using rig = await runnerRig(tools, { models: sessionModels(paying(), noImages) });
      rig.transcript.setModel(rig.conversationId, { ...PAYERS.anthropic.model, id });
      rig.send('Go');
      await rig.idle();
      tools[0] = defineTool({ ...tool, description: 'Looks at something' });
      await rig.restart();
      rig.send('Go on');
      await rig.idle();

      const request = Reworded.parse(JSON.parse(world.asked.at(-1)?.body ?? ''));
      assert.equal(request.tools[0]?.description, 'Looks at something');
      assert.ok(JSON.stringify(request.messages).includes('"thinking":"Hm"'), id);
      assert.equal(request.thinking.block_binding.prefix_mismatch_behavior, 'drop_block', id);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

const Reworded = z.object({
  tools: z.array(z.object({ description: z.string() })),
  messages: z.array(z.unknown()),
  thinking: z.object({ block_binding: z.object({ prefix_mismatch_behavior: z.string() }) }),
});

test('the first request of a chat stays small', async () => {
  // Characters of the system prompt and the tools as they are sent, which every chat pays for: 18,816 when this was set.
  // For 17,433 of them and a short first message, Claude Sonnet 5.6 counted 5,395 tokens.
  const MOST = 19_300;
  await using rig = await lifecycleRig({ FIRECRAWL_API_KEY: 'fake-key' });
  await rig.services().credentials.signIn(TOKENS);
  const { id } = await rig.create();
  await rig.run(id, 'Hello');
  const { system, tools } = z
    .object({ system: z.unknown(), tools: z.unknown() })
    .parse(JSON.parse(rig.bodies[0] ?? ''));
  const size = JSON.stringify({ system, tools }).length;

  assert.ok(
    size <= MOST,
    `The system prompt and the tools take ${size} characters, and ${MOST} is the limit. Make a text shorter, put a rare tool behind tool_search, or raise the limit on purpose in this pull request.`,
  );
});
