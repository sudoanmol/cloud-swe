/**
 * Path: server/test/codemode.test.ts
 * Used by: bun run test.
 * Purpose: Code mode: a script's sequential and parallel tools, its isolation, its resumption after a restart, the commands it leaves, and its limits on compute, memory and threads.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import type { CodemodeRun } from '@earendil-works/pi-codemode';

import { MAX_SCRIPTS, ScriptSandbox } from '../src/tools/scripts.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, model, waitFor } from './rig.ts';
import { commandIdentity, commandProgress } from './sandbox-reader.ts';

const script = (code: string): Call => ({ id: crypto.randomUUID(), name: 'codemode', arguments: { code } });

test(
  'a script runs sequential and parallel tools with isolated globals and a store, and one cut off by a restart goes on without rerunning a call',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();
    const dispatches = () => rig.requests('POST', /\/commands$/).map(({ body }) => commandIdentity(body));
    const lastResult = () => toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '';

    try {
      const session = await rig.create();

      const send = async (code: string) =>
        rig.accepted(await rig.send(session.id, 'Run the script', undefined, script(code)));

      const settled = () => rig.settled(session.id);

      await send(`await tools.write({path: 'script.txt', content: 'from-script'});
store('file', 'script.txt');
const textFile = await tools.read({path: 'script.txt'});
const results = await Promise.all([
  tools.bash({command: 'printf parallel-one; sleep 0.3'}),
  tools.bash({command: 'printf parallel-two; sleep 0.3'})
]);
return {textFile, outputs: results.map(r => r.output)};`);
      assert.equal((await settled()).run.kind, 'completed');
      assert.match(lastResult(), /from-script/);
      assert.match(lastResult(), /parallel-one/);
      assert.match(lastResult(), /parallel-two/);
      assert.equal(dispatches().length, 2);

      await send(`await tools.bash({command: 'printf finished >> codemode-once.txt'});
await tools.bash({command: 'printf once >> codemode-once.txt; printf before; sleep 4'});
return {saved: load('file'), result: await tools.read({path: 'codemode-once.txt'})};`);

      await waitFor(
        async () => dispatches().length,
        (count) => count >= 4,
      );
      const nested = dispatches()[3];
      assert.ok(nested);
      // The second command runs in the sandbox before the restart.
      await waitFor(
        () => commandProgress(nested),
        (progress) => progress?.output.includes('before') === true,
      );
      await rig.restart();
      assert.equal((await settled()).run.kind, 'completed');
      assert.equal(
        dispatches().length,
        4,
        'the script gets the first result back and reattaches to the second command',
      );
      assert.match(lastResult(), /script.txt/);
      assert.match(lastResult(), /"finishedonce"/);

      await send(
        `await tools.todo({action: 'create', subject: 'From a script'});
return {globals: [typeof process, typeof fetch, typeof require, typeof setTimeout, typeof models], recursion: ALL_TOOLS.some(t => t.name === 'codemode'), asks: ALL_TOOLS.some(t => t.name === 'ask_user_question' || t.name === 'request_network_secret')};`,
      );
      assert.equal((await settled()).run.kind, 'completed');
      assert.equal(lastResult().match(/undefined/g)?.length, 5);
      assert.match(lastResult(), /"recursion":false/);
      assert.match(lastResult(), /"asks":false/);
      assert.deepEqual(
        (await rig.session(session.id)).todos.map(({ subject }) => subject),
        ['From a script'],
      );

      await send(
        `await tools.write({path: 'kept.txt', content: 'kept-effect'}); store('discard', 'not-committed'); throw new Error('expected-script-error');`,
      );
      assert.equal((await settled()).run.kind, 'completed');
      assert.match(lastResult(), /expected-script-error/);
      await send(`return {discard: load('discard') ?? null, kept: await tools.read({path: 'kept.txt'})};`);
      assert.equal((await settled()).run.kind, 'completed');
      assert.match(lastResult(), /kept-effect/);
      assert.doesNotMatch(lastResult(), /not-committed/);

      await send(
        `await tools.write({path: 'large.txt', content: Array.from({length: 10000}, (_, i) => 'line-' + (i + 1) + '-contents').join('\\n')}); return await tools.read({path: 'large.txt', offset: 9000, limit: 2});`,
      );
      assert.equal((await settled()).run.kind, 'completed');
      assert.match(lastResult(), /line-9000-contents/);
      assert.match(lastResult(), /line-9001-contents/);
      assert.doesNotMatch(lastResult(), /line-9002-contents/);

      await send(`// @options: {"max_output_tokens": 50}
text('x'.repeat(30000)); return 'spill-tail';`);
      assert.equal((await settled()).run.kind, 'completed');
      assert.match(lastResult(), /spill-tail/);
      assert.match(lastResult(), /Full output:/);
      assert.doesNotMatch(lastResult(), /Could not save/);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a script that returns stops the command it did not wait for, and cancelling the run stops them all',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();
    const dispatches = () => rig.requests('POST', /\/commands$/).map(({ body }) => commandIdentity(body));

    const ended = async (from: number) =>
      (await Promise.all(dispatches().slice(from).map(commandProgress))).map((progress) =>
        progress?.kind === 'exited' ? progress.termination : progress?.kind,
      );

    try {
      const session = await rig.create();

      const send = async (code: string) =>
        rig.accepted(await rig.send(session.id, 'Run the script', undefined, script(code)));

      const left = script(
        `tools.bash({command: 'sleep 30'}); await tools.bash({command: 'sleep 0.2'}); return 'parent-finished';`,
      );

      // The model goes on in the same run, where a command still open would refuse its next one.
      const turns = [[left], [rig.bash('printf next-command')]];
      rig.setAnswer(() => modelAnswer(model.id, turns.shift()));
      await rig.accepted(await rig.send(session.id, 'Run them'));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      rig.setAnswer(undefined);
      const [returned, next] = toolResults(rig.bodies.at(-1) ?? '');
      assert.match(returned?.output ?? '', /parent-finished/);
      assert.match(next?.output ?? '', /next-command/);
      assert.deepEqual((await ended(0)).sort(), ['cancelled', 'exit', 'exit']);

      const { runId } = await send(
        `await Promise.all([1, 2].map(() => tools.bash({command: 'printf started; sleep 30'}))); return 'must-not-return';`,
      );

      await waitFor(
        () => Promise.all(dispatches().slice(3).map(commandProgress)),
        (all) => all.length === 2 && all.every((progress) => progress?.output === 'started'),
      );

      const cancelled = await rig.api(`${rig.conversation(session.id)}/cancel`, {
        operationId: crypto.randomUUID(),
        runId,
      });

      assert.equal(cancelled.status, 202);
      assert.equal((await rig.settled(session.id)).run.kind, 'cancelled');
      assert.deepEqual(await ended(3), ['cancelled', 'cancelled']);
    } finally {
      await rig.close();
    }
  },
);

test(
  'an endless script is ended at its compute limit, the server answers meanwhile, and the next script runs',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ SCRIPT_COMPUTE_MS: '2000' });
    const lastResult = () => toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '';

    try {
      const session = await rig.create();
      // The command alone takes longer than the limit: only computing counts.
      const endless = `await tools.bash({command: 'sleep 3'}); while (true) {}`;
      await rig.accepted(await rig.send(session.id, 'Run the script', undefined, script(endless)));
      let slowest = 0;

      for (;;) {
        const asked = performance.now();
        const { run } = await rig.session(session.id);
        slowest = Math.max(slowest, performance.now() - asked);

        if (run.kind === 'completed') break;
        await sleep(20);
      }

      assert.ok(slowest < 1_000, `the slowest answer took ${slowest} ms`);
      assert.match(lastResult(), /Script timed out: it computed for 2 seconds/);
      assert.match(lastResult(), /bash \(ok\)/, 'the command that outlasted the limit had finished');

      await rig.accepted(await rig.send(session.id, 'Run another', undefined, script(`return 'still-works';`)));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      assert.match(lastResult(), /still-works/);
    } finally {
      await rig.close();
    }
  },
);

test(
  'scripts past the most that run at once are refused, and the model can tell why',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const code = `await tools.bash({command: 'sleep 2'}); return 'ran-to-the-end';`;
      const calls = Array.from({ length: MAX_SCRIPTS + 1 }, () => script(code));
      await rig.accepted(await rig.send(session.id, 'Run them all', undefined, calls));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      const outputs = toolResults(rig.bodies.at(-1) ?? '').map(({ output }) => output);
      assert.equal(outputs.filter((output) => /ran-to-the-end/.test(output)).length, MAX_SCRIPTS);
      assert.equal(outputs.filter((output) => /already running.*Try again once one has ended/.test(output)).length, 1);
    } finally {
      await rig.close();
    }
  },
);

/** Starts a script as Pi does, in a sandbox of its own that stores no image. Its calls to `tools.wait` go to `onWait`. */
function start(code: string, computeMs: number, signal: AbortSignal, onWait: (run: CodemodeRun, call: number) => void) {
  const started = Promise.withResolvers<void>();

  const run: CodemodeRun = new ScriptSandbox(computeMs, async () => undefined).start(code, {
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

test(
  'a script is limited by all it computes, however it is split up, and by its heap',
  { timeout: 30_000 },
  async () => {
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

    const full = `const kept = []; for (;;) kept.push('x'.repeat(100_000) + kept.length);`;
    const outcome = await start(full, 20_000, signal, answer).result;
    assert.match(outcome.ok ? 'it ended well' : outcome.error.message, /out of memory/);
  },
);

test(
  'a script stuck in one long built-in is ended too, without stalling the server, and holds its place until its thread is gone',
  { timeout: 60_000 },
  async () => {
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
  },
);
