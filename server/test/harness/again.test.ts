import assert from 'node:assert/strict';
import test from 'node:test';

import type { ToolResultMessage } from '@earendil-works/pi-ai';

import type { Tool } from '../../src/harness/tools.ts';
import { runnerRig, says } from '../support/runner-rig.ts';

/** What the model reads of the last of some `bash` calls, which print and exit as scripted. */
async function lastOf(idea: 'delta' | 'nudge', runs: { command: string; output: string; wrong?: string }[]) {
  const outputs = [...runs];

  const bash: Tool = {
    name: 'bash',
    description: 'Runs it',
    parameters: { type: 'object', properties: {} },
    run: async () => {
      const { output = '', wrong } = outputs.shift() ?? {};

      return wrong === undefined
        ? { output }
        : { output, isError: true, diagnostics: [{ severity: 'error', code: wrong, message: 'It failed' }] };
    },
  };

  await using rig = await runnerRig([bash], { ideas: [idea] });
  let last: ToolResultMessage | undefined;

  rig.answer(
    ...runs.map(({ command }, index) => says('', { id: `call-${index}`, name: 'bash', arguments: { command } })),
    ({ messages }) => {
      last = messages.findLast((message) => message.role === 'toolResult');

      return says('Done');
    },
  );

  rig.send();
  await rig.idle();

  return last?.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n') ?? '';
}

test('a test run again says what changed since the last time', async () => {
  const run = (output: string) => ({ command: 'bun test', output });
  const first = run('src/a.ts(3,5): error TS1: no\n✗ adds up (1.2 ms)\n✗ takes away (3 ms)\n2 failed');
  const second = run('src/a.ts(9,1): error TS1: no\n✗ adds up (4 ms)\n✗ divides (1 ms)\n2 failed');

  assert.match(
    await lastOf('delta', [first, { command: 'ls', output: 'a' }, second]),
    /command: 1 new, 1 gone, 2 the same\./,
  );
  assert.match(await lastOf('delta', [first, { ...second, wrong: 'exit_code' }]), /command: 1 new/);
  // It didn't get to the end, so what is missing says nothing.
  assert.doesNotMatch(await lastOf('delta', [first, { ...run(''), wrong: 'timeout' }]), /Failure lines/);
  assert.doesNotMatch(await lastOf('delta', [first]), /Failure lines/);
  assert.doesNotMatch(await lastOf('delta', [run('ok'), run('ok')]), /Failure lines/);
});

test('the third call in a row that fails the same way is told so', async () => {
  const fails = { command: 'make', output: 'no rule', wrong: 'exit_code' };
  assert.match(await lastOf('nudge', [fails, fails, fails]), /failed 3 times in a row/);
  assert.doesNotMatch(await lastOf('nudge', [fails, fails]), /in a row/);
  assert.doesNotMatch(await lastOf('nudge', [fails, fails, { command: 'ls', output: '' }, fails]), /in a row/);
});
