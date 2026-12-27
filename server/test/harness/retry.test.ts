import assert from 'node:assert/strict';
import test from 'node:test';

import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';

import { MODEL } from '../support/fakes.ts';
import { call, waitFor } from '../support/rig.ts';
import { refuses, runnerRig, says } from '../support/runner-rig.ts';

const times = <T>(count: number, value: T) => Array.from({ length: count }, () => value);

test('an overloaded model is asked again for 26 minutes, waiting longer each time, and then the run fails', async () => {
  await using rig = await runnerRig();
  rig.answer(...times(31, refuses('overloaded')), says('Too late'));
  const { operationId } = rig.send();
  const waits: number[] = [];

  while (waits.length < 30) {
    const wait = await rig.retryIn();
    waits.push(wait);
    assert.equal(rig.asked(), waits.length);
    assert.equal(rig.input(operationId)?.retry.count, waits.length);
    await rig.pass(wait);
  }

  await rig.idle();
  assert.equal(rig.asked(), 31);
  const ended = rig.input(operationId);
  assert.deepEqual([ended?.status, ended?.error?.code], ['failed', 'overloaded']);

  // Each wait is up to a tenth shorter than 2 s, 4 s, 8 s … 60 s.
  for (const [index, wait] of waits.entries()) {
    const longest = Math.min(2000 * 2 ** index, 60_000);
    assert.ok(wait <= longest && wait >= longest * 0.9 - 1, `wait ${index + 1} was ${wait} ms`);
  }

  const minutes = waits.reduce((sum, wait) => sum + wait) / 60_000;
  assert.ok(minutes > 23 && minutes < 27, `${minutes} minutes`);
});

test('an answer starts the count again', async () => {
  await using rig = await runnerRig();
  rig.answer(...times(5, refuses('overloaded')), says('Looking', call('none')), refuses('overloaded'), says('Done'));
  const { operationId } = rig.send();

  for (let count = 0; count < 5; count++) await rig.pass(await rig.retryIn());
  // The request after the tool call fails for the first time.
  const wait = await rig.retryIn();
  assert.equal(rig.input(operationId)?.retry.count, 1);
  assert.ok(wait <= 2000, `${wait} ms`);
  await rig.pass(wait);
  await rig.idle();

  assert.equal(rig.asked(), 8);
  const ended = rig.input(operationId);
  assert.deepEqual([ended?.status, ended?.retry.count, ended?.error], ['done', 0, null]);
});

test('a stop ends the wait at once, and the model is asked nothing more', async () => {
  await using rig = await runnerRig();
  rig.answer(refuses('overloaded'), says('Too late'));
  const { operationId, runId } = rig.send();
  await rig.retryIn();
  await rig.stop(runId);

  assert.equal(rig.input(operationId)?.status, 'cancelled');
  await rig.idle();
  await rig.pass(60_000);
  assert.equal(rig.asked(), 1);
});

test('a restart goes on with the wait and the count', async () => {
  await using rig = await runnerRig();
  rig.answer(...times(4, refuses('overloaded')), says('Done'));
  const { operationId } = rig.send();
  await rig.pass(await rig.retryIn());
  await rig.pass(await rig.retryIn());
  const wait = await rig.retryIn();
  await rig.pass(wait - 1000);
  await rig.restart();
  await rig.pass(999);
  assert.deepEqual([rig.asked(), rig.input(operationId)?.retry.count], [3, 3]);

  await rig.pass(1);
  await rig.pass(await rig.retryIn());
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.input(operationId)?.status], [5, 'done']);
});

test('a request the provider declined by its policy ends the run, and says so', async () => {
  await using rig = await runnerRig();
  rig.answer(refuses('refused'), says('Never asked for'));
  const { operationId } = rig.send();
  await rig.idle();
  assert.equal(rig.asked(), 1);
  assert.deepEqual([rig.input(operationId)?.status, rig.input(operationId)?.error?.code], ['failed', 'refused']);
});

test('a billing error fails the run at once', async () => {
  await using rig = await runnerRig();
  rig.answer(refuses('billing'));
  const { operationId } = rig.send();
  await rig.idle();
  const ended = rig.input(operationId);
  assert.deepEqual([ended?.status, ended?.error?.code, rig.asked()], ['failed', 'billing', 1]);
});

test("a stop keeps what the model had written, and none of its provider's own words", async () => {
  const written = says('Half an');
  const models = createModels();
  const { provider } = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.id }] });
  models.setProvider({
    ...provider,
    streamSimple: (_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: written });
      options?.signal?.addEventListener('abort', () => {
        // As pi-ai does it: in the message that it has already shown.
        const error = Object.assign(written, {
          stopReason: 'aborted',
          errorMessage: 'private-provider-detail',
        } as const);
        stream.push({ type: 'error', reason: 'aborted', error });
      });

      return stream;
    },
  });
  await using rig = await runnerRig([], { models });
  const { runId } = rig.send();
  await waitFor(() => rig.isWriting(), Boolean);
  await rig.stop(runId);
  const kept = rig.transcript.newest(rig.conversationId, 'assistant');
  assert.match(JSON.stringify(kept), /Half an/);
  assert.doesNotMatch(JSON.stringify(kept), /private-provider-detail/);
});
