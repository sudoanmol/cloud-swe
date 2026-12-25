// Scripts through the server and a real sandbox: what becomes of the commands and subagents they start.

import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { isSubagents } from '../support/provider-request.ts';
import { call, model, waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress } from '../support/sandbox-reader.ts';

const script = (code: string) => call('execute', { code });

/** A chat that may run scripts. */
async function scripting() {
  const rig = await lifecycleRig({ AGENT_SCRIPTS: 'true' });
  const { id } = await rig.create();
  const commands = () => rig.dispatches().map(({ body }) => commandIdentity(body));

  return {
    ...rig,
    id,
    commands,
    start: async (code: string) => rig.accepted(await rig.send(id, 'Run the script', undefined, script(code))),
    /** How the commands ended. */
    endings: async () =>
      (await Promise.all(commands().map(commandProgress))).map((progress) =>
        progress?.kind === 'exited' ? progress.termination : progress?.kind,
      ),
    /** Waits until so many commands have written `started`. */
    started: (count: number) =>
      waitFor(
        () => Promise.all(commands().map(commandProgress)),
        (all) => all.filter((progress) => progress?.output.includes('started')).length === count,
      ),
  };
}

test('an agent can write scripts only when the server is set so', async () => {
  for (const [settings, has] of [
    [{}, false],
    [{ AGENT_SCRIPTS: 'true' }, true],
  ] as const) {
    await using rig = await lifecycleRig(settings);
    const { id } = await rig.create();
    const asked: string[] = [];
    rig.setAnswer((body) => {
      asked.push(body);

      return modelAnswer(model.id, []);
    });
    await rig.run(id, 'Hello');
    assert.equal(asked[0]?.includes('"name":"execute"'), has);
  }
});

test('a script gets files and exit codes, and a command it did not wait for is stopped when it ends', async () => {
  await using rig = await scripting();

  const first = script(`await tools.write({ path: 'a.txt', content: 'from the script' });
const [failed, file] = await Promise.all([tools.bash({ command: 'echo no >&2; exit 3' }), tools.read({ path: 'a.txt' })]);
tools.bash({ command: 'printf started; sleep 30' });
await tools.bash({ command: 'sleep 1' });
return { code: failed.exitCode, output: failed.output, file };`);

  // The model goes on in the same run, where a command still open would refuse its next one.
  const turns = [[first], [rig.bash('printf next-command')]];
  rig.setAnswer(() => modelAnswer(model.id, turns.shift()));
  await rig.run(rig.id, 'Run them');
  const [returned, next] = rig.results();
  assert.equal(returned?.output, '{"code":3,"output":"no\\n","file":"from the script"}');
  assert.match(next?.output ?? '', /next-command/);
  assert.deepEqual((await rig.endings()).sort(), ['cancelled', 'exit', 'exit', 'exit']);
});

test("stopping the run stops all of a script's commands, which the app shows with the script", async () => {
  await using rig = await scripting();

  const { runId } = await rig.start(
    `await Promise.all([1, 2].map((n) => tools.bash({ command: 'printf started' + n + '; sleep 30' }))); return 'must not return'`,
  );

  await rig.started(2);
  const { live } = await rig.snapshot(rig.id);
  assert.deepEqual(
    live.tools.map(({ name }) => name),
    ['execute'],
  );
  assert.match(JSON.stringify(live.tools[0]?.outcome), /2\. bash [^]*: running/);

  await rig.cancelled(await rig.cancel(rig.id, runId));
  assert.equal((await rig.settled(rig.id)).run.kind, 'cancelled');
  assert.deepEqual(await rig.endings(), ['cancelled', 'cancelled']);
});

test('a script that a restart cut off is not run again: it says what it had done, and its command is stopped', async () => {
  await using rig = await scripting();
  const once = `await tools.bash({ command: 'printf once >> count.txt' });
await tools.bash({ command: 'printf started; sleep 30; printf late >> count.txt' });
return 'must not return';`;

  await rig.start(once);
  await rig.started(1);
  await rig.restart();
  assert.equal((await rig.settled(rig.id)).run.kind, 'completed');
  assert.match(
    rig.lastOutput(),
    /1\. bash .*once >> count\.txt"\}: ok\n2\. bash .*: cut off, and may have done part[^]*execute was interrupted/,
  );
  assert.deepEqual(await rig.endings(), ['exit', 'cancelled']);

  await rig.run(rig.id, 'Look', script(`return tools.read({ path: 'count.txt' })`));
  assert.equal(rig.lastOutput(), 'once');
});

test('a script gives tasks to subagents and gets their reports, which come nowhere else', async () => {
  await using rig = await scripting();
  const code = `const reports = await Promise.all(['one', 'two'].map((part) => agent('Look at part ' + part, { isolation: 'shared' })));
return reports.map((report) => /Part (one|two) is fine/.exec(report)?.[1]);`;
  const asked: string[] = [];

  rig.setAnswer((body) => {
    const part = /Look at part (one|two)/.exec(body)?.[1];
    if (part && isSubagents(body)) return modelAnswer(model.id, [], { text: `Part ${part} is fine` });
    asked.push(body);

    return modelAnswer(model.id, asked.length === 1 ? [script(code)] : []);
  });

  await rig.run(rig.id, 'Look at both');
  assert.equal(rig.lastOutput(), '["one","two"]');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(asked.length, 2, 'no report came as a message');
  assert.equal((await rig.list()).sessions.length, 3);
});
