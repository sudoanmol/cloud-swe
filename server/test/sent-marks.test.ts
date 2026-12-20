/**
 * Path: server/test/sent-marks.test.ts
 * Used by: bun run test.
 * Purpose: Pure unit coverage of sentMessages() plus one end-to-end check that Pi stamps steered vs new-turn marks across restart and history pagination, and that a steer whose tool round a compaction summarized away still reads steered.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { type Entry, HistoryResponse, type SentMessage } from '@cloud-swe/protocol';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { Response as WorkerResponse } from 'miniflare';

import { USER_MESSAGE_KIND } from '../src/sessions/attachments.ts';
import { sentMessages } from '../src/sessions/sent.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { type Call, model, waitFor } from './rig.ts';

type FakeEntry = {
  id: number;
  kind: string;
  createdAt: number;
  data?: { operationId: string; attachments: string[] };
  byTaskId?: number;
  model?: { role: 'user' | 'assistant' | 'toolResult'; content: never[] }[];
};

function record(
  id: number,
  options: { kind?: string; role?: 'user' | 'assistant' | 'toolResult'; operationId?: string; byTaskId?: number },
): EntryRecord {
  const entry: FakeEntry = {
    id,
    kind: options.kind ?? (options.operationId ? USER_MESSAGE_KIND : 'pi.message'),
    createdAt: 0,
  };

  if (options.operationId) entry.data = { operationId: options.operationId, attachments: [] };

  if (options.byTaskId !== undefined) entry.byTaskId = options.byTaskId;

  if (options.role) entry.model = [{ role: options.role, content: [] }];

  // SAFETY: sentMessages only reads id, kind, data, byTaskId, and model[].role on each entry record.
  return entry as never;
}

test('sentMessages derives steered marks from Pi placement, page boundaries and out-of-order head markers', async () => {
  const op1 = crypto.randomUUID();
  const op2 = crypto.randomUUID();
  const op3 = crypto.randomUUID();
  const op4 = crypto.randomUUID();

  // Entry 1: idle user message (no byTaskId) -> steered: false
  // Entry 2: toolResult, Entry 3: model-only notice (ignored), Entry 4: steer placed by task -> steered: true
  // Entry 5: server-written answer (not USER_MESSAGE_KIND) -> unmarked
  // Entry 6: assistant final answer, Entry 7: follow-up/late steer placed by task -> steered: false
  // Entry 8: head marker listed out of order at the front (must be sorted by ID)
  const records = [
    record(8, { kind: 'pi.head' }),
    record(1, { role: 'user', operationId: op1 }),
    record(2, { role: 'toolResult' }),
    record(3, { kind: 'cloud-swe.notice' }),
    record(4, { role: 'user', operationId: op2, byTaskId: 10 }),
    record(5, { role: 'user', kind: 'pi.message' }),
    record(6, { role: 'assistant' }),
    record(7, { role: 'user', operationId: op3, byTaskId: 10 }),
  ];

  const marks = await sentMessages(records, async () => []);
  assert.deepEqual(marks.get(1), { operationId: op1, steered: false });
  assert.deepEqual(marks.get(4), { operationId: op2, steered: true });
  assert.equal(marks.get(5), undefined, 'server-written messages carry no mark');
  assert.deepEqual(marks.get(7), { operationId: op3, steered: false });

  // Page starting at a steered entry falls back to `earlier` (newest first) to find the toolResult before it.
  let lookedBefore: number | undefined;

  const paged = await sentMessages([record(12, { role: 'user', operationId: op4, byTaskId: 11 })], async (before) => {
    lookedBefore = before;

    return [record(11, { kind: 'cloud-swe.notice' }), record(10, { role: 'toolResult' })];
  });

  assert.equal(lookedBefore, 12);
  assert.deepEqual(paged.get(12), { operationId: op4, steered: true });
});

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

type Held = { body: string; answer: (calls?: Call[], text?: string) => void };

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
  'a steer taken after a tool round is marked steered on snapshot, restart and pagination, while a late steer starts a new turn',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const model = held(rig);

    const send = async (sessionId: string, text: string, mode: 'reject' | 'steer' | 'followUp' = 'reject') =>
      rig.accepted(
        await rig.api(`/v1/sessions/${sessionId}/conversations/1/messages`, {
          operationId: crypto.randomUUID(),
          text,
          mode,
        }),
      );

    try {
      const session = await rig.create();
      const first = await send(session.id, 'Tidy the tests');
      await model.request(0);
      const steer = await send(session.id, 'Use pnpm, not npm', 'steer');

      (await model.request(0)).answer(toolRound());
      const next = await model.request(1);
      assert.match(next.body, /Use pnpm, not npm/, 'the run went on with the steer');

      const during = (await rig.snapshot(session.id)).history.entries;
      assert.deepEqual(sentOf(during, 'Tidy the tests'), { operationId: first.operationId, steered: false });
      assert.deepEqual(sentOf(during, 'Use pnpm'), { operationId: steer.operationId, steered: true });

      const late = await send(session.id, 'Too late to steer', 'steer');

      // Final answer before reading `late`, so `late` starts its own turn with steered: false.
      next.answer();
      const third = await model.request(2);
      assert.match(third.body, /Too late to steer/);
      third.answer();
      await rig.settled(session.id);

      await rig.restart();
      const entries = (await rig.history(session.id)).entries;
      assert.deepEqual(sentOf(entries, 'Tidy the tests'), { operationId: first.operationId, steered: false });
      assert.deepEqual(sentOf(entries, 'Use pnpm'), { operationId: steer.operationId, steered: true });
      assert.deepEqual(sentOf(entries, 'Too late to steer'), { operationId: late.operationId, steered: false });

      // A page starting at the steer resolves the preceding tool round via `earlier`.
      const index = entries.indexOf(userMessage(entries, 'Use pnpm'));
      const page = await rig.api(`/v1/sessions/${session.id}/conversations/1/history?limit=${entries.length - index}`);
      const paged = HistoryResponse.parse(await page.json());
      assert.equal(paged.entries[0]?.id, entries[index]?.id);
      assert.deepEqual(sentOf(paged.entries, 'Use pnpm'), { operationId: steer.operationId, steered: true });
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
