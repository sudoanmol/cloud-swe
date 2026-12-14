/**
 * Path: server/test/sent-marks.test.ts
 * Used by: pnpm test.
 * Purpose: Each message the person sent says how it reached the agent: steered only when Pi took it into a running turn after a tool round, even once a compaction summarized that round away; a steer to an idle chat, a follow-up and a steer the run ended before reading start their own turns; messages the server writes carry no mark.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { type Entry, HistoryResponse, type SentMessage } from '@cloud-swe/protocol';
import type { Response as WorkerResponse } from 'miniflare';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { type Call, model, waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

type Held = { body: string; answer: (calls?: Call[], text?: string) => void };

/** Holds every model request until the test answers it, with the tool calls it names. */
function held(rig: Rig) {
  const requests: Held[] = [];

  rig.setAnswer(
    (body, request) =>
      new Promise<WorkerResponse>((resolve) => {
        const answer = (calls: Call[] = [], text?: string) =>
          resolve(modelAnswer(model.id, calls, text === undefined ? {} : { text }));

        requests.push({ body, answer });
        request.signal.addEventListener('abort', () => answer(), { once: true });
      }),
  );

  return {
    request: (index: number) => waitFor(async () => requests[index]),
    count: () => requests.length,
    release: () => {
      for (const pending of requests) pending.answer();
    },
  };
}

// A call that fails validation at once: a tool round that needs no sandbox.
const toolRound = (): Call[] => [{ id: crypto.randomUUID(), name: 'todo', arguments: {} }];

async function send(rig: Rig, sessionId: string, text: string, mode: 'reject' | 'steer' | 'followUp' = 'reject') {
  const path = `/v1/sessions/${sessionId}/conversations/1/messages`;

  return rig.accepted(await rig.api(path, { operationId: crypto.randomUUID(), text, mode }));
}

const userMessage = (entries: readonly Entry[], text: string) => {
  const found = entries.find(
    (entry) =>
      entry.kind === 'message' &&
      entry.role === 'user' &&
      entry.content.some((block) => block.kind === 'text' && block.text.includes(text)),
  );

  assert.ok(found?.kind === 'message', `no user message with "${text}"`);

  return found;
};

const sentOf = (entries: readonly Entry[], text: string): SentMessage | undefined => userMessage(entries, text).sent;

test(
  'a steer the run takes after a tool round is marked steered, under its own operation ID, on every read',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const model = held(rig);

    try {
      const session = await rig.create();
      const first = await send(rig, session.id, 'Tidy the tests');
      await model.request(0);
      const steer = await send(rig, session.id, 'Use pnpm, not npm', 'steer');

      (await model.request(0)).answer(toolRound());
      const next = await model.request(1);
      assert.match(next.body, /Use pnpm, not npm/, 'the run went on with the steer');

      const expected = {
        first: { operationId: first.operationId, steered: false },
        steer: { operationId: steer.operationId, steered: true },
      };

      // While the run still works, the snapshot already says so.
      const during = (await rig.snapshot(session.id)).history.entries;
      assert.equal((await rig.session(session.id)).run.kind, 'running');
      assert.deepEqual(sentOf(during, 'Tidy the tests'), expected.first);
      assert.deepEqual(sentOf(during, 'Use pnpm'), expected.steer);

      next.answer();
      const done = await rig.settled(session.id);
      // The session reports its newest message's run; the steer started no run of its own.
      assert.deepEqual(done.run, { kind: 'completed', runId: steer.runId });
      assert.equal(model.count(), 2, 'one run took both');

      await rig.restart();
      const entries = (await rig.history(session.id)).entries;
      assert.deepEqual(sentOf(entries, 'Tidy the tests'), expected.first);
      assert.deepEqual(sentOf(entries, 'Use pnpm'), expected.steer);
      assert.ok(
        entries.every((entry) => entry.kind !== 'message' || entry.role === 'user' || entry.sent === undefined),
        "the agent's messages carry no mark",
      );

      // A page that starts at the steer reads the tool round before it from the page before.
      const index = entries.indexOf(userMessage(entries, 'Use pnpm'));
      const page = await rig.api(`/v1/sessions/${session.id}/conversations/1/history?limit=${entries.length - index}`);
      const paged = HistoryResponse.parse(await page.json());
      assert.equal(paged.entries[0]?.id, entries[index]?.id);
      assert.ok(paged.nextCursor);
      assert.deepEqual(sentOf(paged.entries, 'Use pnpm'), expected.steer);
    } finally {
      model.release();
      await rig.close();
    }
  },
);

test(
  'a steer to an idle chat, a follow-up, and a steer the run answered before reading each start their own turn',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const model = held(rig);

    try {
      const session = await rig.create();
      const idle = await send(rig, session.id, 'Steer into a quiet chat', 'steer');
      await model.request(0);
      const follow = await send(rig, session.id, 'Then run the suite', 'followUp');
      const late = await send(rig, session.id, 'Too late to steer', 'steer');

      // The model's final answer comes before any tool round, so both wait for the next run.
      (await model.request(0)).answer();
      const next = await model.request(1);
      assert.match(next.body, /Then run the suite/);
      assert.match(next.body, /Too late to steer/);
      assert.deepEqual((await rig.session(session.id)).run, { kind: 'running', runId: follow.runId });
      next.answer();
      await rig.settled(session.id);

      const entries = (await rig.history(session.id)).entries;
      assert.deepEqual(sentOf(entries, 'Steer into a quiet chat'), { operationId: idle.operationId, steered: false });
      assert.deepEqual(sentOf(entries, 'Then run the suite'), { operationId: follow.operationId, steered: false });
      assert.deepEqual(sentOf(entries, 'Too late to steer'), { operationId: late.operationId, steered: false });
    } finally {
      model.release();
      await rig.close();
    }
  },
);

test('a steer whose tool round a compaction summarized away still reads steered', { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig();
  const model = held(rig);

  try {
    const session = await rig.create();
    // Sizes in Pi's estimate (3.5 characters a token): the steer and the answer after it pass the 20k tokens a
    // summary keeps only together, so the cut falls right at the steer, and the whole chat is over the 40k a manual
    // compaction needs.
    await send(rig, session.id, `Read this first ${'lorem '.repeat(10_600)}`);
    await model.request(0);
    const steer = await send(rig, session.id, `Keep this steer ${'ipsum '.repeat(3_400)}`, 'steer');

    (await model.request(0)).answer(toolRound());
    const next = await model.request(1);
    assert.match(next.body, /Keep this steer/, 'the run went on with the steer');
    next.answer([], `Done ${'dolor '.repeat(10_500)}`);
    await rig.settled(session.id);

    const compacted = await rig.api(`/v1/sessions/${session.id}/conversations/1/compact`, {});
    assert.equal(compacted.status, 202, await compacted.clone().text());
    const summary = await model.request(2);
    assert.match(summary.body, /context summarization assistant/);
    summary.answer();
    await waitFor(
      () => rig.session(session.id),
      (s) => s.compaction === null && s.compactionFailure === null,
    );

    // The context now starts at the summary, then the steer: the tool round before it is only in the summary.
    const context = (await rig.snapshot(session.id)).history.entries;
    assert.equal(context[0]?.kind === 'native' && context[0].nativeKind, 'pi.compaction');
    assert.equal(
      context.some((entry) => entry.kind === 'message' && entry.role === 'user' && entry.sent?.steered === false),
      false,
      'the first message was summarized away',
    );

    const expected = { operationId: steer.operationId, steered: true };
    assert.deepEqual(sentOf(context, 'Keep this steer'), expected);
    assert.deepEqual(sentOf((await rig.history(session.id)).entries, 'Keep this steer'), expected);
  } finally {
    model.release();
    await rig.close();
  }
});

test("a question's answer, which the server writes, carries no mark", { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig();
  const option = (label: string) => ({ label, description: label });

  const ask: Call = {
    id: crypto.randomUUID(),
    name: 'ask_user_question',
    arguments: {
      questions: [
        { question: 'Which cache?', header: 'Cache', options: [option('Redis'), option('LRU')], multiSelect: false },
      ],
    },
  };

  try {
    const session = await rig.create();
    const asked = await rig.accepted(await rig.send(session.id, 'Add caching', undefined, ask));
    const [question] = (await rig.settled(session.id)).questions;
    assert.ok(question);

    const answered = await rig.api(`/v1/sessions/${session.id}/questions/${question.id}`, {
      answers: [{ questionIndex: 0, optionIndexes: [1] }],
    });

    assert.equal(answered.status, 200, await answered.clone().text());

    // The answer starts a run of its own, so the session reads settled only once the third request was made.
    await waitFor(
      async () => rig.bodies.length,
      (count) => count >= 3,
    );
    await rig.settled(session.id);

    const entries = (await rig.history(session.id)).entries;
    assert.deepEqual(sentOf(entries, 'Add caching'), { operationId: asked.operationId, steered: false });
    assert.equal(sentOf(entries, 'User has answered your questions'), undefined);
  } finally {
    await rig.close();
  }
});
