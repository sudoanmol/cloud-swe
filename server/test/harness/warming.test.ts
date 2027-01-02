import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import { z } from 'zod';

import { saveBackground, StoredBackgroundCommand } from '../../src/commands/background-store.ts';
import { prepared } from '../../src/commands/state.ts';
import { defineTool } from '../../src/harness/tools.ts';
import { sessionModels } from '../../src/sessions/pi-models.ts';
import { noImages } from '../support/fakes.ts';
import { paying } from '../support/prompt-cache.ts';
import { providers, type Said } from '../support/providers.ts';
import { call, printed, waitFor } from '../support/rig.ts';
import { runnerRig } from '../support/runner-rig.ts';
import { answerFetch, realFetch } from '../support/server.ts';

const MINUTE = 60_000;
const PROMPT = `Build it ${'word '.repeat(40_000)}`;
const Sent = z.looseObject({ max_tokens: z.number(), messages: z.array(z.unknown()) });

/** A chat on Claude whose one command runs until `finish`. Its messages are long enough for the cache to matter. */
async function building(text = PROMPT, ...then: Said[]) {
  const rest = Array.from({ length: 20 }, () => ({ text: 'Done' }));
  const world = providers({ calls: [call('build', {})] }, ...then, ...rest);
  let inFlight = 0;

  // Counts a model request until the server has read its whole answer, not only until it was sent.
  const track = async (request: Request) => {
    inFlight++;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      inFlight--;
    };

    try {
      const response = await world.outbound(request);
      if (!response?.body) {
        finish();

        return response;
      }

      const reader = response.body.getReader();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const read = await reader.read();
          if (cancelled) return;
          if (read.done) {
            finish();
            controller.close();
          } else controller.enqueue(read.value);
        },
        async cancel(reason) {
          cancelled = true;
          finish();
          await reader.cancel(reason);
        },
      });

      return new Response(body, { status: response.status, headers: response.headers });
    } catch (error) {
      finish();
      throw error;
    }
  };

  answerFetch(track);
  const done = Promise.withResolvers<void>();

  const build = defineTool({
    name: 'build',
    description: 'Builds it',
    parameters: z.object({}),
    execute: async (_, { signal }) => {
      signal.addEventListener('abort', () => done.resolve(), { once: true });
      await done.promise;

      return { output: 'built' };
    },
  });

  const models = sessionModels(paying(), noImages);
  const rig = await runnerRig([build], { models });
  rig.transcript.setModel(rig.conversationId, { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' });
  const { operationId, runId } = rig.send(text);
  await waitFor(() => world.asked[0]);
  // The answer is saved and its command has started.
  await waitFor(() => rig.transcript.newest(rig.conversationId, 'assistant'));

  const id = crypto.randomUUID();

  return {
    ...rig,
    runId,
    /** Whether a background command of the chat's is to wake it. */
    owesWake: (wakes: boolean) => {
      const at = Date.UTC(2026, 0, 1);
      const now = new Date(at).toISOString();

      saveBackground(
        rig.store,
        StoredBackgroundCommand.parse({
          id,
          command: 'make',
          cwd: '/',
          conversationId: String(rig.conversationId),
          startedAt: now,
          record: prepared({ workspaceId: crypto.randomUUID(), operationId: id }, at),
          checkedAt: null,
          endedAt: null,
          handedOver: true,
          wakeAt: wakes ? now : null,
          reader: null,
        }),
      );
    },
    status: () => rig.input(operationId)?.status,
    sent: () => world.asked.map(({ body }) => Sent.parse(JSON.parse(body))),
    /**
     * Lets time pass, and whatever that sends be answered. `sends` is how many new model requests the time should
     * bring: zero is a quiet period, where a bug that sends too much should show up.
     */
    wait: async (ms: number, sends = 0) => {
      const before = world.asked.length;
      await rig.pass(ms);

      if (sends > 0)
        await waitFor(
          () => world.asked.length,
          (count) => count >= before + sends,
        );
      // oxlint-disable-next-line tests/no-real-time-wait -- quiet window proving no extra warming request fires.
      else await setTimeout(50);

      await waitFor(
        () => inFlight,
        (count) => count === 0,
      );
      // Let the answer's continuation save what it paid and schedule the next wait before the clock moves again.
      await setImmediate();
    },
    finish: async () => {
      done.resolve();
      await rig.idle();
    },
    async [Symbol.asyncDispose]() {
      done.resolve();
      await rig[Symbol.asyncDispose]();
      globalThis.fetch = realFetch;
    },
  };
}

test('while a command runs, the last request is sent again before its prompt cache is lost', async () => {
  await using rig = await building();
  await rig.wait(4 * MINUTE);
  assert.equal(rig.sent().length, 1);
  await rig.wait(MINUTE, 1);
  await rig.wait(4.5 * MINUTE, 1);

  const [first, ...again] = rig.sent();
  assert.equal(again.length, 2, 'once every four and a half minutes');
  for (const request of again) assert.deepEqual(request, { ...first, max_tokens: 1 });
  assert.equal(rig.transcript.entries(rig.conversationId).length, 2, 'the transcript knows nothing of it');
  const { input, cacheRead } = rig.transcript.usage();
  assert.ok(input + cacheRead > 3 * 70_000, `the chat's cost counts it: ${input + cacheRead} tokens`);

  await rig.finish();
  assert.equal(rig.status(), 'done');
  assert.equal(rig.sent().length, 4);
  await rig.wait(10 * MINUTE);
  assert.equal(rig.sent().length, 4, 'nothing is kept warm once the calls have ended');
});

test('a cache that is lost while it is kept warm is logged', async () => {
  await using rig = await building(PROMPT, { text: 'Done', cached: 0 });
  assert.match(await printed(() => rig.wait(4.5 * MINUTE, 1), /Prompt cache lost/), /Prompt cache lost/);
});

test('a cache is kept for an hour at most', async () => {
  await using rig = await building();
  for (let index = 1; index <= 20; index++) await rig.wait(4.5 * MINUTE, index <= 13 ? 1 : 0);

  assert.equal(rig.sent().length, 1 + 13);
});

test('one error does not end it, and two in a row do', async () => {
  const failed = { status: 529 };
  await using rig = await building(PROMPT, failed, { text: 'Done' }, failed, failed);
  await rig.wait(4.5 * MINUTE, 1);
  assert.equal(rig.sent().length, 2);
  await rig.wait(5000, 1);
  assert.equal(rig.sent().length, 3, 'it is tried again before the cache is lost');

  await rig.wait(4.5 * MINUTE, 1);
  await rig.wait(5000, 1);
  assert.equal(rig.sent().length, 5);
  await rig.wait(5000);
  await rig.wait(10 * MINUTE);
  assert.equal(rig.sent().length, 5);
});

test('nothing is sent again when that would cost more than it saves', async () => {
  await using rig = await building('Short');
  await rig.wait(5 * MINUTE);
  assert.equal(rig.sent().length, 1);
});

test('a stop and another model each end it', async () => {
  await using stopped = await building();
  await stopped.stop(stopped.runId);
  await stopped.wait(5 * MINUTE);
  assert.equal(stopped.sent().length, 1);
  await stopped[Symbol.asyncDispose]();

  await using switched = await building();
  switched.transcript.setModel(switched.conversationId, { provider: 'google', id: 'gemini-4-neon', effort: 'high' });
  await switched.wait(5 * MINUTE);
  assert.equal(switched.sent().length, 1);
});

test('a chat that its command is to wake is kept warm until then, and is not at work', async () => {
  await using rig = await building();
  rig.owesWake(true);
  await rig.finish();
  await rig.wait(5 * MINUTE, 1);

  const sent = rig.sent();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { ...sent[1], max_tokens: 1 }, 'the last request is the one that is kept');
  assert.equal(rig.status(), 'done');
  await rig.idle();

  rig.send('More');
  await rig.idle();
  assert.equal(rig.sent().length, 4);
  await rig.wait(5 * MINUTE, 1);
  assert.equal(rig.sent().length, 5, 'one request at a time, for the newest answer');

  rig.owesWake(false);
  await rig.wait(5 * MINUTE);
  assert.equal(rig.sent().length, 5, 'nothing wakes it any more');
});

test('a summary ends it, because the next request begins another way', async () => {
  const text = '## Goal\nShip it\n\n## Next Steps\n1. Test it';
  await using rig = await building(PROMPT, { text: 'Built' }, { text: 'Done' }, { text }, { status: 401 });
  rig.owesWake(true);
  await rig.finish();
  rig.send(PROMPT);
  await rig.idle();
  rig.shrink(60_000);
  const { operationId } = rig.send('Go on');
  await rig.idle();
  assert.ok(rig.transcript.newest(rig.conversationId, 'compaction'), 'a summary was made');
  assert.equal(rig.input(operationId)?.status, 'failed', 'and no request came after it');
  const { length } = rig.sent();
  await rig.wait(5 * MINUTE);
  assert.equal(rig.sent().length, length);
});

test('going back ends it, because the next request leaves out what came after', async () => {
  await using rig = await building();
  rig.owesWake(true);
  await rig.finish();
  const { model } = rig.transcript.requireConversation(rig.conversationId);
  const conversationId = rig.transcript.createConversation(model);
  rig.store.saveSession({ ...rig.store.requireSession(), conversationId });
  rig.wake();
  await rig.idle();
  const { length } = rig.sent();
  await rig.wait(5 * MINUTE);
  assert.equal(rig.sent().length, length);
});
