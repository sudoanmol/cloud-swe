import assert from 'node:assert/strict';
import test from 'node:test';

import { OperationId } from '@cloud-swe/protocol';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import type { CodemodeRun } from '@earendil-works/pi-codemode';
import { z } from 'zod';

import { readEnv } from '../../src/env.ts';
import type { ToolResult } from '../../src/harness/entries.ts';
import { threadTools } from '../../src/harness/orchestrator.ts';
import { taskFrom } from '../../src/harness/said.ts';
import { send } from '../../src/harness/threads.ts';
import { defineTool, runCall, type Tool } from '../../src/harness/tools.ts';
import { scriptTool } from '../../src/tools/codemode.ts';
import { MAX_SCRIPTS, ScriptSandbox } from '../../src/tools/script-sandbox.ts';
import { fakeSession, MODEL, noThreads, storedSession, transcriptOf, userSaid } from '../support/fakes.ts';
import { mcpRig, said } from '../support/mcp-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { report } from '../support/mcp-tools.ts';
import { call, waitFor } from '../support/rig.ts';
import { refuses, says } from '../support/runner-rig.ts';
import { settings } from '../support/server.ts';

const KEY = 'planted-mcp-server-key';
const REF = { entryId: 1, callId: 'script-1' };

const textOf = ({ content }: ToolResult) =>
  content.map((block) => (block.type === 'text' ? block.text : `[${block.mimeType}]`)).join('\n');

/** A chat that runs scripts, with no server and no sandbox around it. `tools` are its own. */
function scripting(...tools: Tool[]) {
  const rig = mcpRig();
  const { store, mcp } = rig;
  const transcript = transcriptOf(store);
  const traced: string[] = [];
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.id }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let conversationId = store.requireSession().conversationId;
  let shown = '';

  const script: Tool = scriptTool({
    env: readEnv({ ...settings, DATA_DIR: '/unused' }),
    store,
    transcript,
    mcp,
    threads: noThreads,
    models,
    tools: () => [...tools, script],
    trace: { toolStarted: (_: unknown, name: string) => void traced.push(name), toolEnded: () => {} },
    credentials: { modelStatus: () => ({ configured: true }) },
  } as unknown as Parameters<typeof scriptTool>[0]);

  const run = (code: string, signal = new AbortController().signal) =>
    runCall(
      script,
      { type: 'toolCall', ...call('execute', { code }) },
      {
        ref: REF,
        conversationId,
        runId: '',
        operationId: '',
        signal,
        progress: ({ output = '' }) => {
          shown = output;
        },
      },
    );

  return {
    ...rig,
    transcript,
    tools,
    script,
    traced,
    run,
    answers: faux.setResponses.bind(faux),
    /** What the app shows of the script while it runs. */
    shown: () => shown,
    /** What a script that ended well returned. */
    returned: async (code: string): Promise<unknown> => {
      const result = await run(code);
      assert.equal(result.isError, false, said(result));

      return JSON.parse(textOf(result));
    },
    /** Goes back to before the entry `before`. */
    rewind: (before: number) => {
      conversationId = transcript.createConversation(MODEL, { conversation: conversationId, upto: before - 1 });
    },
    spoke: (text: string) => transcript.append(conversationId, { kind: 'user', user: userSaid(text) }).id,
  };
}

/** A tool that takes a moment, and says how many of it run at once. */
function slowTool() {
  const seen = { open: 0, most: 0 };

  const tool = defineTool({
    name: 'slow',
    description: 'Takes a moment.',
    parameters: z.object({ n: z.number(), forEver: z.boolean().default(false) }),
    async execute({ n, forEver }, { signal }) {
      seen.open++;
      seen.most = Math.max(seen.most, seen.open);

      try {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          if (!forEver) setTimeout(resolve, 30);
        });
      } finally {
        seen.open--;
      }

      if (n < 0) throw new Error(`${n} is negative`);

      return { output: `slow ${n}` };
    },
  });

  return { tool, seen };
}

test('a script calls tools side by side, and only what it returns or prints comes back', async () => {
  const { tool, seen } = slowTool();
  await using chat = scripting(tool);

  const result = await chat.run(`text('three of them');
const all = await Promise.all([1, 2, 3].map((n) => tools.slow({ n })));
return { last: all.at(-1), failed: await tools.slow({ n: -1 }).catch((error) => error.message) };`);

  assert.equal(textOf(result), 'three of them\n{"last":"slow 3","failed":"-1 is negative"}');
  assert.equal(seen.most, 3);
  assert.deepEqual(chat.traced, ['slow', 'slow', 'slow', 'slow']);
  assert.match(chat.shown(), /^Calls it made:\n1\. slow \{"n":1\}: ok\n[^]*4\. slow \{"n":-1\}: failed$/);
});

test('a script reaches nothing of the server, and not the tools that are for the model or the person', async () => {
  const names = ['set_environment_variable', 'ask_user_question', 'request_network_secret', 'skill', 'thread_list'];
  const tools = names.map((name) =>
    defineTool({ name, description: '', parameters: z.object({}), execute: () => ({ output: '' }) }),
  );
  await using chat = scripting(...tools);

  assert.deepEqual(
    await chat.returned(`return {
  reach: ['process', 'Bun', 'fetch', 'require', 'setTimeout', 'WebAssembly', 'agent'].filter((name) => name in globalThis),
  tools: ALL_TOOLS.map(({ name }) => name),
};`),
    { reach: [], tools: ['thread_list'] },
  );
  const failed = await chat.run(`return import('node:fs')`);
  assert.equal(failed.isError, true);
});

test('a script that fails says what it had done and where it failed', async () => {
  const { tool } = slowTool();
  await using chat = scripting(tool);
  const failed = await chat.run(`await tools.slow({ n: 1 });\nthrow new Error('it broke')`);
  assert.equal(failed.isError, true);
  assert.match(said(failed), /1\. slow \{"n":1\}: ok[^]*Error: it broke\n.*:2:/);
  assert.match(said(await chat.run('return await tools.nope({})')), /tools\.nope does not exist/);
  assert.match(said(await chat.run(`return await tools.slow('1')`)), /n: missing/);
});

test('MCP tools give data or their whole text, are found by api, and leak no key', async () => {
  await using remote = mcpServer({ key: KEY });
  await using chat = scripting();
  chat.put('my-tracker', { url: remote.url, headers: { 'X-Api-Key': KEY } });

  const signature = /tools\.my_tracker__create_issue\(args: \{ title: string \/\* What it is about/;
  assert.match(textOf(await chat.run(`return api({ query: 'create issue' })`)), signature);
  assert.match(textOf(await chat.run(`return api('my-tracker')`)), signature);
  assert.match(
    textOf(await chat.run(`return tools.my_tracker__create_issue({ title: 'Written as shown' })`)),
    /"id":7/,
  );

  assert.deepEqual(
    await chat.returned(`const made = await tools.my_tracker.createIssue({ title: 'Fix login' });
const report = await tools.my_tracker.report({});
return { made, length: report.length, echo: await tools.my_tracker.echo({ text: 'hi' }), failed: await tools.my_tracker.fail({}).catch((error) => error.message) };`),
    { made: { id: 7 }, length: report.length, echo: 'hi: [redacted]', failed: 'The project is locked.' },
  );
  assert.equal(textOf(await chat.run('image((await tools.my_tracker.picture({})).images[0])')), '[image/png]');
  assert.match(said(await chat.run(`return tools.my_tracker.nope({})`)), /my-tracker has no tool called nope/);
});

test('a script asks a model, and what that costs is counted', async () => {
  await using chat = scripting();
  chat.answers([says('blue'), says('red'), refuses('auth')]);

  const answers = await chat.returned(
    `return [await llm('Which colour?', { system: 'One word.' }), await llm('Another?'), await llm('More?').catch((error) => error.message)]`,
  );
  assert.deepEqual(answers, ['blue', 'red', refuses('auth').errorMessage]);
  assert.ok(chat.transcript.usage().totalTokens > 0);
  assert.match(said(await chat.run(`return llm('Hi', { model: 'gpt-1' })`)), /There is no model gpt-1/);
});

test('what a script stores is there for later ones, but not from a failed one, nor after a rewind past it', async () => {
  await using chat = scripting();
  chat.spoke('Go');
  await chat.run(`store('files', ['a.ts']); store('gone', 1)`);
  await chat.run(`store('files', []); throw new Error('no')`);
  await chat.run(`store('gone', undefined)`);
  const read = `return [load('files') ?? null, load('gone') ?? null]`;
  assert.deepEqual(await chat.returned(read), [['a.ts'], null]);

  const second = chat.spoke('Go on');
  chat.rewind(second);
  assert.deepEqual(await chat.returned(read), [['a.ts'], null], 'it was written before the cut');
  const third = chat.spoke('And on');
  await chat.run(`store('files', ['b.ts'])`);
  chat.rewind(third);
  assert.deepEqual(await chat.returned(read), [null, null]);
});

test('scripts that run at once store no more together than one may', async () => {
  await using chat = scripting();
  const store = (name: string) =>
    chat.run(`for (const n of [1, 2, 3]) store('${name}' + n, 'x'.repeat(200_000)); return 'done'`);
  const ended = await Promise.all([store('a'), store('b')]);
  const [full, ...others] = ended.filter(({ isError }) => isError);
  assert.ok(full && others.length === 0);
  assert.match(textOf(full), /done/);
  assert.match(said(full), /was not kept: [^]* more than 1 MB/);
  assert.deepEqual(await chat.returned(`return ['a1', 'a2', 'a3', 'b1', 'b2', 'b3'].filter(load).length`), 3);
});

test('a report a script asked for and did not wait for comes as a message instead', async () => {
  const child = fakeSession();
  const operationId = OperationId.parse(crypto.randomUUID());

  const delegate = defineTool({
    name: 'delegate_task',
    description: '',
    parameters: z.object({ title: z.string(), task: z.string(), isolation: z.string(), wait: z.boolean() }),
    async execute({ title, task, wait }, { ref, signal }) {
      if (task !== 'Never ends') return { output: `Report of ${title}: ${wait}` };
      const { store } = chat;
      const said = taskFrom(store.db, store.id, { text: task, hasOwnSandbox: false });
      send(store.db, { operationId, from: store.id, to: child.id, mode: 'steer', said, call: ref });

      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    },
  });

  await using chat = scripting(delegate);
  storedSession(child, chat.db);

  const said = await chat.returned(
    `return [await agent('Look at a.ts\\nand b.ts', { isolation: 'shared' }), await agent('Look', { isolation: 'shared', title: 'Named' })]`,
  );
  assert.deepEqual(said, ['Report of Look at a.ts: true', 'Report of Named: true']);

  const waiting = () =>
    chat.db.sql.query<{ call: string | null }, []>('SELECT call_id AS call FROM thread_deliveries').get()?.call;
  const left = chat.run(
    `agent('Never ends', { isolation: 'shared' }); await agent('Look', { isolation: 'shared' }); return 'done'`,
  );
  assert.equal(textOf(await left), 'done');
  assert.equal(waiting(), null);
});

test('a script sees the same chats as its agent does', async () => {
  await using chat = scripting();
  chat.tools.push(...threadTools({ ...chat, threads: noThreads }));
  const other = storedSession(fakeSession(), chat.db);
  assert.match(textOf(await chat.run('return tools.thread_list({})')), /no other sessions you can see/);
  const code = `return tools.thread_read({ session: '${other.id}' })`;
  assert.match(said(await chat.run(code)), new RegExp(`There is no session ${other.id}`));
});

test('what a stopped script had begun is stopped with it, and one that a restart cut off says how far it came', async () => {
  const { tool, seen } = slowTool();
  await using chat = scripting(tool);
  const stop = new AbortController();
  const code = `await tools.slow({ n: 1 }); await tools.slow({ n: 2, forEver: true }); return 'must not return'`;
  const stopped = chat.run(code, stop.signal);
  await waitFor(() => chat.shown().includes('2. slow {"n":2,"forEver":true}: running') || undefined);
  stop.abort();
  assert.equal((await stopped).isError, true);
  assert.equal(seen.open, 0);

  // As after a restart: the rows are all that is left of the script.
  chat.db.sql.query('UPDATE script_calls SET outcome = NULL WHERE n = 2').run();
  const cutOff = await chat.script.cutOff?.(REF);
  assert.match(cutOff ?? '', /1\. slow \{"n":1\}: ok\n2\. slow .*: cut off, and may have done part/);
  assert.match((await chat.script.cutOff?.(REF)) ?? '', /It had made no calls/);
});

test('a loop that only waits ends too', async () => {
  const quick = defineTool({
    name: 'quick',
    description: '',
    parameters: z.object({}),
    execute: () => ({ output: '' }),
  });
  await using chat = scripting(quick);
  assert.match(said(await chat.run('for (;;) await tools.quick({})')), /A script may make 500 calls/);
});

/** Starts a script in a sandbox of its own. Its calls to `tools.wait` go to `onWait`. */
function start(code: string, computeMs: number, signal: AbortSignal, onWait: (run: CodemodeRun, call: number) => void) {
  const started = Promise.withResolvers<void>();

  const run: CodemodeRun = new ScriptSandbox(computeMs).start(code, {
    startedAt: 0,
    seed: 1,
    tools: [{ name: 'wait' }],
    signal,
    onStarted: () => started.resolve(),
    onCall: ({ id }) => onWait(run, id),
  });

  return { result: run.result, started: started.promise };
}

const ignore = () => undefined;

test('a script is limited by all it computes, however it is split up, and by its heap', async () => {
  const { signal } = new AbortController();
  const answer = (run: CodemodeRun, id: number) => run.deliver(id, 0, id, { ok: true, value: undefined });

  const endless = [
    'for (;;) { try { for (;;); } catch {} }',
    'for (;;) await null;',
    // Each stretch is far shorter than the limit.
    'for (;;) { for (let i = 0; i < 100_000; i++); await tools.wait({}); }',
  ];

  for (const code of endless) {
    const outcome = await start(code, 500, signal, answer).result;
    assert.equal(!outcome.ok && outcome.error.kind, 'timeout', code);
  }

  // Waiting for longer than the limit is fine.
  const patient = (run: CodemodeRun, id: number) => void setTimeout(() => answer(run, id), 800);
  assert.equal((await start('await tools.wait({})', 500, signal, patient).result).ok, true);

  const full = `const kept = []; for (;;) kept.push('x'.repeat(100_000) + kept.length);`;
  const outcome = await start(full, 20_000, signal, answer).result;
  assert.match(outcome.ok ? 'it ended well' : outcome.error.message, /out of memory/);
});

test('a script stuck in one long built-in is ended too, without stalling the server, and holds its place until its thread is gone', async () => {
  const waiting = new AbortController();
  let stall = 0;
  let last = performance.now();

  const ticks = setInterval(() => {
    const now = performance.now();
    stall = Math.max(stall, now - last);
    last = now;
  }, 10);

  try {
    const held = Array.from({ length: MAX_SCRIPTS - 1 }, () =>
      start('await tools.wait({});', 10_000, waiting.signal, ignore),
    );

    await Promise.all(held.map(({ started }) => started));

    // QuickJS polls for an interrupt only between steps, and this search is one step of a few seconds.
    const search = `'a'.repeat(80_000).indexOf('a'.repeat(40_000) + 'b')`;
    const stuck = await start(search, 200, waiting.signal, ignore).result;
    assert.equal(!stuck.ok && stuck.error.kind, 'timeout');
    const next = () => start(`return 'ran'`, 10_000, waiting.signal, ignore).result;
    const refused = await next();
    assert.match(refused.ok ? 'it ran' : refused.error.message, /already running/);
    await waitFor(next, ({ ok }) => ok, 40_000);
    assert.ok(stall < 1_000, `the server's thread stood still for ${stall} ms`);
  } finally {
    clearInterval(ticks);
    waiting.abort();
  }
});
