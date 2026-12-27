// The prompt cache comes before every other saving. A provider keeps a request from its first byte on, so one byte that
// changes in the tools, the system prompt or an old message makes the whole chat be paid for again. Each request must
// begin with the one before it, whatever happens in between. `MAY_START_ANEW` names the only exceptions: adding one needs a
// decision and a reason why it can't be avoided.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { MODEL_IDS, type ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

import { defineTool } from '../../src/harness/tools.ts';
import { sessionModels } from '../../src/sessions/pi-models.ts';
import { baseRepo, noImages } from '../support/fakes.ts';
import { realPng } from '../support/images.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { answerTitle } from '../support/model-answer.ts';
import { breaksAt } from '../support/prompt-cache.ts';
import { isSubagents } from '../support/provider-request.ts';
import { answering, type Said } from '../support/providers.ts';
import { type Call, call, waitFor } from '../support/rig.ts';
import { runnerRig } from '../support/runner-rig.ts';
import { answerFetch, realFetch } from '../support/server.ts';

const MAY_START_ANEW = {
  'a summary': 'it takes the place of the messages before it',
  'old output is shortened': 'only once the provider has forgotten the chat, so that all of it is written again anyway',
  'another model': 'each model has a cache of its own',
  'a deploy changes a tool or the system prompt': 'they come first, so every open chat is written again, once',
  // Tested by itself, on many images: server/test/images/tool-images.test.ts.
  'old images are left out': 'a request holds only so many bytes of them, and enough go at once to keep this rare',
};

const MODELS = {
  anthropic: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
  google: { provider: 'google', id: 'gemini-4-neon', effort: 'high' },
  openai: { provider: 'openai', id: 'gpt-6.3-astra', effort: 'high' },
} as const;

const PROVIDERS = ['anthropic', 'google', 'openai'] as const satisfies readonly ModelProvider[];

/** The requests of one chat, each with what had happened before it. */
function chatLog(provider: ModelProvider) {
  const log: { step: string; body: string }[] = [];

  return {
    log,
    /** Every step sent something, and only the ones that may do so started anew. */
    check(steps: readonly string[]) {
      for (const step of steps)
        assert.ok(
          log.some((one) => one.step === step),
          `nothing was sent after: ${step}`,
        );

      const anew = log.slice(1).flatMap(({ step, body }, index) => {
        const broken = breaksAt(provider, log[index]?.body ?? '', body);

        return broken === undefined ? [] : [{ step, broken }];
      });

      const wrong = anew.filter(({ step }) => !Object.hasOwn(MAY_START_ANEW, step));
      assert.deepEqual(
        wrong.map(({ step, broken }) => `${provider}, ${step}: ${broken}`),
        [],
      );

      return anew.map(({ step }) => step);
    },
  };
}

for (const provider of PROVIDERS)
  test(`whatever happens in a chat, each request to ${provider} begins with the one before it`, async () => {
    const chat = chatLog(provider);
    const steps: string[] = [];
    const script: Call[][] = [];
    let step = '';
    let held: Promise<void> | undefined;
    const subagent = Promise.withResolvers<void>();

    const world = answering(async (body): Promise<Said> => {
      if (isSubagents(body)) {
        await subagent.promise;

        return { text: 'The answer is 42' };
      }

      chat.log.push({ step, body });
      const calls = script.shift() ?? [];
      await held;

      return { thinking: `Thought ${chat.log.length}`, text: `Answer ${chat.log.length}`, calls };
    });

    const remote = mcpServer();
    await using rig = await lifecycleRig({
      GEMINI_API_KEY: 'fake-key',
      // One that isn't like this counts as a ChatGPT sign-in, which can't change the effort in the middle.
      OPENAI_API_KEY: 'sk-fake-key',
      FIRECRAWL_API_KEY: 'fake-key',
    });

    rig.setAnswer(async (body, { url }) => {
      const answer = answerTitle(body) ?? (await world.outbound(new Request(url, { method: 'POST', body })));
      assert.ok(answer);

      return answer;
    });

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
    await rig.update(id, { title: 'Named', model: MODELS[provider] });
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

    await rig.update(id, { model: { ...MODELS[provider], effort: 'low' } });
    await run('the effort is changed', [bash('true')]);
    await rig.update(id, { model: MODELS[provider] });
    await run('the effort is changed back', [bash('true')]);

    assert.deepEqual(world.refused, []);
    assert.deepEqual(chat.check(steps), []);
  });

test('only the steps that may start a new prompt do so', async () => {
  const chat = chatLog('anthropic');
  let step = '';
  let calls: Call[] = [];

  const world = answering((body): Said => {
    chat.log.push({ step, body });
    const said = { text: 'Done', calls };
    calls = [];

    return said;
  });

  answerFetch(world.outbound);
  const words = (count: number) => 'word '.repeat(count);

  const search = defineTool({
    name: 'web_search',
    description: 'Says a lot',
    parameters: z.object({ at: z.number() }),
    execute: ({ at }) => ({ output: `${at}\n${`${words(20)}\n`.repeat(300)}` }),
  });

  const models = sessionModels({ modelKey: () => 'key' }, noImages);
  await using rig = await runnerRig([search], { models });

  const run = async (name: string, asked: Call[] = []) => {
    step = name;
    calls = asked;
    rig.send(`Now: ${name} ${words(1000)}`);
    await rig.idle();
  };

  try {
    // Answers carry the real time, so the clock starts there.
    await rig.pass(Date.now());
    rig.transcript.setModel(rig.conversationId, MODELS.anthropic);
    await run(
      'the first message',
      Array.from({ length: 8 }, (_, at) => call('web_search', { at })),
    );
    await run('the next one');
    await rig.pass(6 * 60_000);
    await run('old output is shortened');
    await run('the one after that');

    step = 'a summary';
    const { length } = chat.log;
    rig.inputs.startCompaction(rig.conversationId, 'manual');
    rig.wake();
    await rig.idle();
    // The request for the summary itself is no part of the chat.
    chat.log.length = length;
    await run('a summary');
    await run('the one after the summary');

    rig.transcript.setModel(rig.conversationId, { ...MODELS.anthropic, id: 'claude-haiku-5-5' });
    await run('another model');
    await run('the last one');
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.deepEqual(chat.check(['old output is shortened', 'a summary', 'another model']), [
    'old output is shortened',
    'a summary',
    'another model',
  ]);
});

/**
 * Claude signs its thinking for the prompt it had. After a deploy that rewords a tool, the thinking of every open chat no
 * longer fits, and by default Anthropic refuses the request with status 400. `drop_block` has it leave that thinking out.
 */
test('a chat with thinking in it goes on after a deploy that rewords a tool', async () => {
  const world = answering((body): Said => ({ thinking: 'Hm', text: `Done ${body.length}` }));
  answerFetch(world.outbound);

  try {
    for (const id of MODEL_IDS.anthropic) {
      const tool = { name: 'look', description: 'Looks', parameters: z.object({}), execute: () => ({ output: '' }) };
      const tools = [defineTool(tool)];
      const models = sessionModels({ modelKey: () => 'key' }, noImages);
      await using rig = await runnerRig(tools, { models });
      rig.transcript.setModel(rig.conversationId, { ...MODELS.anthropic, id });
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
  // Characters of the system prompt and the tools as they are sent, which every chat pays for: 17,433 when this was set.
  // Claude Sonnet 5.6 counted 5,395 tokens for them and a short first message.
  const MOST = 18_300;
  await using rig = await lifecycleRig({ FIRECRAWL_API_KEY: 'fake-key' });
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
