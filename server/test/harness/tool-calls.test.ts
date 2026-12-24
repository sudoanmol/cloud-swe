import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import { defineTool } from '../../src/harness/tools.ts';
import { call, waitFor } from '../support/rig.ts';
import { runnerRig, says, saysCut } from '../support/runner-rig.ts';

/** A tool whose calls wait to be let go. */
function waiting(name: string, replay?: 'safe') {
  const started: { label: string; end: () => void }[] = [];

  const tool = defineTool({
    name,
    description: 'Waits',
    replay,
    parameters: z.object({ label: z.string() }),
    execute: ({ label }, { signal }) =>
      new Promise((resolve, reject) => {
        started.push({ label, end: () => resolve({ output: `${label} ended` }) });
        signal.addEventListener('abort', () => reject(new Error('Stopped')));
      }),
  });

  return { tool, started };
}

type Rig = Awaited<ReturnType<typeof runnerRig>>;

const results = ({ transcript, conversationId }: Rig) =>
  transcript.entries(conversationId).flatMap((entry) =>
    entry.kind === 'tool_result'
      ? [
          {
            callId: entry.call.callId,
            isError: entry.result.isError,
            said: [
              ...entry.result.content.map((block) => (block.type === 'text' ? block.text : block.type)),
              ...entry.result.diagnostics.map(({ message }) => message),
            ].join('\n'),
          },
        ]
      : [],
  );

test('calls run side by side, each result is saved as its call ends, and the model is asked once all have', async () => {
  const { tool, started } = waiting('wait');
  await using rig = await runnerRig([tool]);
  rig.answer(says('Waiting', call('wait', { label: 'a' }), call('wait', { label: 'b' })), says('Done'));
  rig.send();
  await waitFor(() => started.length === 2, Boolean);

  started[1]?.end();
  await waitFor(() => results(rig).length === 1, Boolean);
  assert.deepEqual([results(rig)[0]?.said, rig.asked()], ['b ended', 1]);

  started[0]?.end();
  await rig.idle();
  assert.deepEqual([results(rig)[1]?.said, rig.asked()], ['a ended', 2]);
});

test('after a restart a safe call runs again, and for any other the model is told that it was cut off', async () => {
  const [safe, other] = [waiting('safe', 'safe'), waiting('other')];
  await using rig = await runnerRig([safe.tool, other.tool]);
  const calls = [call('safe', { label: 'kept' }), call('other', { label: 'lost' })];
  rig.answer(says('Waiting', ...calls), says('Done'));
  const { operationId } = rig.send();
  await waitFor(() => safe.started.length + other.started.length === 2, Boolean);

  await rig.restart();
  await waitFor(() => safe.started.length === 2, Boolean);
  safe.started[1]?.end();
  await rig.idle();

  assert.equal(other.started.length, 1);
  const [cutOff, again] = results(rig);
  assert.deepEqual([cutOff?.callId, cutOff?.isError], [calls[1]?.id, true]);
  assert.match(cutOff?.said ?? '', /interrupted and may have partially run/);
  assert.deepEqual(again, { callId: calls[0]?.id, isError: false, said: 'kept ended' });
  assert.equal(rig.input(operationId)?.status, 'done');
});

test('a stop gives every call a result, so the next message can be answered', async () => {
  const { tool, started } = waiting('wait', 'safe');
  await using rig = await runnerRig([tool]);
  rig.answer(says('Waiting', call('wait', { label: 'a' }), call('wait', { label: 'b' })), says('Done'));
  const { runId } = rig.send();
  await waitFor(() => started.length === 2, Boolean);
  started[0]?.end();
  await waitFor(() => results(rig).length === 1, Boolean);
  await rig.stop(runId);

  assert.deepEqual(
    results(rig).map(({ said }) => said),
    ['a ended', 'Tool wait was aborted'],
  );

  const next = rig.send('Go on');
  await rig.idle();
  assert.equal(rig.input(next.operationId)?.status, 'done');
});

test('a call of a tool that is not there, or with arguments that do not fit, fails without ending the run', async () => {
  const { tool, started } = waiting('wait');
  await using rig = await runnerRig([tool]);
  rig.answer(says('Trying', call('missing'), call('wait', { label: { not: 'text' } })), says('Done'));
  rig.send();
  await rig.idle();
  const said = results(rig).map((result) => [result.isError, result.said] as const);
  assert.ok(said.length === 2 && said.every(([isError]) => isError));
  assert.ok(said.some(([, text]) => /Tool missing is not available/.test(text)));
  assert.equal(started.length, 0);
  assert.equal(rig.asked(), 2);
});

test('no call of an answer that was cut off runs, and the model is told so', async () => {
  const { tool, started } = waiting('wait');
  await using rig = await runnerRig([tool]);
  rig.answer(saysCut('Writing', call('wait', { label: 'a' })), says('Done'));
  const { operationId } = rig.send();
  await rig.idle();

  assert.match(results(rig)[0]?.said ?? '', /not run: your answer reached its output limit/);
  assert.deepEqual([started.length, rig.asked(), rig.input(operationId)?.status], [0, 2, 'done']);
});

test('an error that repeats a large argument is cut', async () => {
  const { tool } = waiting('wait');
  await using rig = await runnerRig([tool]);
  rig.answer(says('Trying', call('wait', { wrong: 'x'.repeat(400_000) })), says('Done'));
  rig.send();
  await rig.idle();
  const [result] = results(rig);
  assert.ok(result?.isError && result.said.length <= 4096, String(result?.said.length));
});

test('what the server had to say with a withdrawn message still reaches the model', async () => {
  const { tool, started } = waiting('wait');
  await using rig = await runnerRig([tool]);
  rig.answer(says('Waiting', call('wait', { label: 'a' })), says('Done'));
  const { runId } = rig.send();
  await waitFor(() => started.length === 1, Boolean);
  rig.send('Later', 'Your sandbox is a new one');
  await rig.stop(runId);

  const notices = rig.transcript
    .entries(rig.conversationId)
    .flatMap((entry) => (entry.kind === 'notice' ? [entry.notice.text] : []));

  assert.deepEqual(notices, ['Your sandbox is a new one']);
});

test('a schema says which numbers fit, and nothing about the ones any number fits', () => {
  const { parameters } = defineTool({
    name: 'count',
    description: 'Counts',
    parameters: z.object({ from: z.int().optional(), limit: z.int().min(1).max(50) }),
    execute: () => ({ output: '' }),
  });

  assert.deepEqual(parameters['properties'], {
    from: { type: 'integer' },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  });
});
