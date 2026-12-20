/**
 * Path: server/test/interaction.test.ts
 * Used by: bun run test.
 * Purpose: ask_user_question returns at once and its answer reaches the agent, across a restart, a stopped sandbox, a refused delivery and a cancellation; todos follow the conversation.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deserialize } from 'node:v8';

import { CancelRunResponse } from '@cloud-swe/protocol';
import { type AnswerQuestionRequest, Question, type QuestionItems } from '@cloud-swe/protocol/interaction';
import type { ToolCall } from '@earendil-works/pi-ai';
import { z } from 'zod';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { threadDatabases, waitFor, model } from './rig.ts';

const option = (label: string) => ({ label, description: `About ${label}` });

const questions = [
  {
    question: 'Which cache?',
    header: 'Cache',
    options: [{ ...option('Redis'), preview: '```ts\nredis()\n```' }, option('LRU')],
  },
  { question: 'Which checks?', header: 'Checks', options: [option('Lint'), option('Test')], multiSelect: true },
];

type Args = ToolCall['arguments'];

const call = (name: string, args: Args) => ({ id: crypto.randomUUID(), name, arguments: args });
const ask = (items: z.input<typeof QuestionItems> = questions) => call('ask_user_question', { questions: items });
const todo = (args: Args) => call('todo', args);

const Filed = z.object({ afterEntry: z.int() });

/** The `afterEntry` of a request row the session's Thread stored, read from its SQLite file. */
async function storedAfterEntry(storage: string, key: string): Promise<number | undefined> {
  for (const path of await threadDatabases(storage)) {
    const database = new DatabaseSync(path, { readOnly: true });

    try {
      const kv = database.prepare(`SELECT 1 FROM sqlite_master WHERE name = '_cf_KV'`).get();
      const row = kv ? database.prepare('SELECT value FROM _cf_KV WHERE key = ?').get(key) : undefined;

      // Durable Object storage keeps each value in V8's serialization format.
      if (row?.value instanceof Uint8Array) return Filed.parse(deserialize(row.value)).afterEntry;
    } finally {
      database.close();
    }
  }

  return undefined;
}

/**
 * The newest question records where in the conversation it was asked: after the entry that called the tool and before
 * that call's result. A rewind before the call removes it; one after keeps it.
 */
async function assertFiledAtItsCall(rig: Awaited<ReturnType<typeof lifecycleRig>>, sessionId: string, id: string) {
  const { entries } = await rig.history(sessionId);
  const result = entries.findLast((entry) => entry.kind === 'tool' && entry.name === 'ask_user_question');
  const toolCallId = result?.kind === 'tool' ? result.toolCallId : undefined;

  const asked = entries.find(
    (entry) =>
      entry.kind === 'message' &&
      entry.content.some((block) => block.kind === 'tool_call' && block.toolCallId === toolCallId),
  );

  const afterEntry = await storedAfterEntry(rig.storage, 'question:' + id);

  assert.ok(result && asked && afterEntry !== undefined);
  assert.ok(
    Number(asked.id) <= afterEntry && afterEntry < Number(result.id),
    `${asked.id} <= ${afterEntry} < ${result.id}`,
  );
}

test(
  'a question survives a restart and a stopped sandbox, and its first answer starts one new run',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_STATE_CACHE_MS: '200' });

    try {
      const session = await rig.create();
      const path = `/v1/sessions/${session.id}`;
      const answer = (id: string, body: AnswerQuestionRequest) => rig.api(`${path}/questions/${id}`, body);

      const sent = await rig.accepted(await rig.send(session.id, 'Add caching', undefined, ask()));
      const asked = await rig.settled(session.id);
      assert.equal(asked.run.kind, 'completed');
      assert.equal(rig.bodies.length, 2, 'the agent gets another request after asking');
      assert.match(rig.bodies.at(-1) ?? '', /Keep working on anything/);
      const [question] = asked.questions;
      assert.equal(question?.state, 'pending');
      assert.equal(question.questions[1]?.multiSelect, true);
      assert.equal(question.questions[0]?.options[0]?.preview, '```ts\nredis()\n```');
      assert.deepEqual((await rig.snapshot(session.id)).session.questions, asked.questions);
      await assertFiledAtItsCall(rig, session.id, question.id);

      assert.equal((await answer(crypto.randomUUID(), { decline: true })).status, 404);
      assert.equal((await answer(question.id, { answers: [{ questionIndex: 0, optionIndexes: [0] }] })).status, 400);
      assert.equal((await rig.session(session.id)).questions[0]?.state, 'pending', 'a partial answer changes nothing');

      await rig.restart();
      assert.equal((await rig.session(session.id)).questions[0]?.state, 'pending');

      await rig.sandbox(session.workspace.id, '/stop', '{}');
      await waitFor(
        () => rig.session(session.id),
        (current) => current.workspace.state === 'stopped',
      );

      const answers = [
        { questionIndex: 0, optionIndexes: [], text: 'Memcached' },
        { questionIndex: 1, optionIndexes: [1, 0], notes: 'fast ones' },
      ];

      const answered = await answer(question.id, { answers, globalNote: 'ship today' });
      assert.equal(answered.status, 200, await answered.clone().text());
      assert.equal(Question.parse(await answered.json()).state, 'answered');
      await waitFor(
        async () => rig.bodies.length,
        (count) => count === 3,
      );
      await rig.settled(session.id);
      assert.match(
        rig.bodies.at(-1) ?? '',
        /User has answered your questions: \\"Which cache\?\\"=\\"Memcached\\"\. \\"Which checks\?\\"=\\"Lint, Test\\"\. user notes: fast ones\. global note: ship today\./,
      );
      assert.ok(rig.requests('POST', /\/resume$/).length >= 1, 'the answer resumes the stopped sandbox');

      // The person's message carries its mark; the answer, which the server writes, carries none.
      const { entries } = await rig.history(session.id);

      const userMessage = (text: string) => {
        const found = entries.find(
          (entry) =>
            entry.kind === 'message' &&
            entry.role === 'user' &&
            entry.content.some((block) => block.kind === 'text' && block.text.includes(text)),
        );

        assert.ok(found?.kind === 'message', `no user message with "${text}"`);

        return found;
      };

      assert.deepEqual(userMessage('Add caching').sent, { operationId: sent.operationId, steered: false });
      assert.equal(userMessage('User has answered your questions').sent, undefined);

      const shown = (await rig.session(session.id)).questions[0];
      assert.equal(shown?.questions[0]?.options[0]?.preview, undefined, 'an answered question drops its previews');

      // A lost receipt or a second client gets the first answer back and starts nothing.
      const repeated = await answer(question.id, { decline: true });
      assert.equal(repeated.status, 200);
      assert.equal(Question.parse(await repeated.json()).state, 'answered');
      assert.equal(rig.bodies.length, 3);

      await rig.accepted(await rig.send(session.id, 'Again', undefined, ask()));
      await waitFor(
        () => rig.session(session.id),
        (current) => current.questions.length === 2 && current.run.kind === 'completed',
      );
      const declined = (await rig.session(session.id)).questions.at(-1);
      assert.ok(declined);
      await assertFiledAtItsCall(rig, session.id, declined.id);
      const models = rig.bodies.length;
      assert.equal((await answer(declined.id, { decline: true })).status, 200);
      await waitFor(
        async () => rig.bodies.length,
        (count) => count === models + 1,
      );
      assert.match(rig.bodies.at(-1) ?? '', /User declined to answer questions/);
      await rig.settled(session.id);
    } finally {
      await rig.close();
    }
  },
);

test('a rejected question files nothing, and an answer joins work still running', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig();

  try {
    const session = await rig.create();
    const bad = [{ question: 'Which?', header: 'Which', options: [option('Other'), option('LRU')] }];

    await rig.accepted(await rig.send(session.id, 'Go', undefined, ask(bad)));
    await waitFor(
      async () => rig.bodies.length,
      (count) => count === 2,
    );
    await rig.settled(session.id);
    const rejected = toolResults(rig.bodies.at(-1) ?? '').at(-1);
    assert.equal(rejected?.isError, true);
    assert.match(rejected?.output ?? '', /Option label is reserved \(Other, Type something\., Next\)/);
    assert.deepEqual((await rig.session(session.id)).questions, []);

    let round = [ask(), rig.bash('sleep 3; printf finished')];

    rig.setAnswer(() => {
      const answer = modelAnswer(model.id, round);
      round = [];

      return answer;
    });

    const before = rig.bodies.length;
    await rig.accepted(await rig.send(session.id, 'Both'));

    const open = await waitFor(
      () => rig.session(session.id),
      (current) => current.questions.length === 1,
    );

    const [question] = open.questions;
    assert.ok(question);
    assert.equal(open.run.kind, 'running', 'the command is still going when the answer arrives');

    const answers = [
      { questionIndex: 0, optionIndexes: [1] },
      { questionIndex: 1, optionIndexes: [0] },
    ];

    const answered = await rig.api(`/v1/sessions/${session.id}/questions/${question.id}`, { answers });
    assert.equal(answered.status, 200, await answered.clone().text());

    await waitFor(
      async () => rig.bodies.length,
      (count) => count === before + 2,
    );
    await rig.settled(session.id);
    assert.equal(rig.bodies.length, before + 2, 'the answer joins the run instead of starting another');
    assert.match(rig.bodies.at(-1) ?? '', /User has answered your questions/);
    assert.match(rig.bodies.at(-1) ?? '', /finished/);
  } finally {
    await rig.close();
  }
});

test(
  'an answer the session refuses is delivered later by the job, with no client retry',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_STATE_CACHE_MS: '200', DELIVERY_INTERVAL_MS: '500' });

    try {
      const session = await rig.create();

      await rig.accepted(await rig.send(session.id, 'Add caching', undefined, ask()));
      const [question] = (await rig.settled(session.id)).questions;
      assert.ok(question);

      await rig.sandbox(session.workspace.id, '/stop', '{}');
      await waitFor(
        () => rig.session(session.id),
        (current) => current.workspace.state === 'stopped',
      );

      // The sandbox will not resume, so the session refuses the answer's message.
      rig.setIntercept(({ path }) =>
        path.endsWith('/resume') ? new Response('sandbox unreachable', { status: 503 }) : undefined,
      );
      const before = rig.bodies.length;

      const answered = await rig.api(`/v1/sessions/${session.id}/questions/${question.id}`, { decline: true });
      assert.equal(answered.status, 200, await answered.clone().text());
      assert.equal(Question.parse(await answered.json()).state, 'declined', 'the answer stands');
      assert.equal(rig.bodies.length, before);

      rig.setIntercept(() => undefined);
      await waitFor(
        async () => rig.bodies.length,
        (count) => count > before,
        60_000,
      );
      await rig.settled(session.id);
      assert.equal(rig.bodies.length, before + 1, 'delivered once');
      assert.match(rig.bodies.at(-1) ?? '', /User declined to answer questions/);
    } finally {
      await rig.close();
    }
  },
);

test(
  'cancelling keeps a queued answer for the model instead of restoring it, even when the cancel cannot confirm stop',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const first = await rig.create();
      await rig.accepted(await rig.send(first.id, 'Add caching', undefined, ask()));
      const [q1] = (await rig.settled(first.id)).questions;
      assert.ok(q1);

      const work1 = await rig.accepted(await rig.send(first.id, 'Work', undefined, rig.bash('sleep 30')));
      await waitFor(async () => rig.requests('POST', /\/commands$/)[0]);

      const answered1 = await rig.api(`/v1/sessions/${first.id}/questions/${q1.id}`, { decline: true });
      assert.equal(answered1.status, 200, await answered1.clone().text());

      const queued1 = await waitFor(
        () => rig.session(first.id),
        (current) => current.pending.some(({ status }) => status === 'queued'),
      );

      assert.equal(queued1.pending.length, 2, 'the answer waits behind the running command');

      const cancelled1 = await rig.api(`/v1/sessions/${first.id}/conversations/1/cancel`, {
        operationId: crypto.randomUUID(),
        runId: work1.runId,
      });

      assert.equal(cancelled1.status, 202, await cancelled1.clone().text());
      assert.deepEqual(CancelRunResponse.parse(await cancelled1.json()).restoredMessages, []);

      const stopped = await rig.settled(first.id);
      assert.equal(stopped.run.kind, 'cancelled');
      assert.equal(stopped.questions[0]?.state, 'declined');

      const before = rig.bodies.length;
      await rig.accepted(await rig.send(first.id, 'Carry on'));
      await rig.settled(first.id);
      assert.equal(rig.bodies.length, before + 1, 'the cancelled answer started no run of its own');
      assert.match(rig.bodies.at(-1) ?? '', /User declined to answer questions[\s\S]*Carry on/);

      // Second session on the same rig: the cancel withdraws the queued answer then fails to reach the sandbox.
      const second = await rig.create();
      await rig.accepted(await rig.send(second.id, 'Add caching', undefined, ask()));
      const [q2] = (await rig.settled(second.id)).questions;
      assert.ok(q2);

      const commandsBefore = rig.requests('POST', /\/commands$/).length;
      const work2 = await rig.accepted(await rig.send(second.id, 'Work', undefined, rig.bash('sleep 30')));
      await waitFor(async () => rig.requests('POST', /\/commands$/).length > commandsBefore || undefined);

      const answered2 = await rig.api(`/v1/sessions/${second.id}/questions/${q2.id}`, { decline: true });
      assert.equal(answered2.status, 200, await answered2.clone().text());

      await waitFor(
        () => rig.session(second.id),
        (current) => current.pending.some(({ status }) => status === 'queued'),
      );

      rig.setIntercept(() => new Response('sandbox unreachable', { status: 503 }));

      const cancelled2 = await rig.api(`/v1/sessions/${second.id}/conversations/1/cancel`, {
        operationId: crypto.randomUUID(),
        runId: work2.runId,
      });

      assert.equal(cancelled2.status, 503, await cancelled2.clone().text());
      rig.setIntercept(() => undefined);

      // The user sends a message instead of cancelling again, so nothing retries that cancel.
      await rig.accepted(await rig.send(second.id, 'Carry on'));
      await rig.settled(second.id);
      assert.match(rig.bodies.at(-1) ?? '', /User declined to answer questions[\s\S]*Carry on/);
    } finally {
      await rig.close();
    }
  },
);

test('todos reach clients live and survive a restart and compaction', { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig();

  try {
    const session = await rig.create();
    const events = await rig.events(session.id);

    const run = async (args: Args) => {
      const before = rig.bodies.length;
      await rig.accepted(await rig.send(session.id, 'Todo', undefined, todo(args)));
      await waitFor(
        async () => rig.bodies.length,
        (count) => count === before + 2,
      );
      await rig.settled(session.id);

      return toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output;
    };

    assert.equal(await run({ action: 'create', subject: 'First' }), 'Created #1: First (pending)');
    assert.equal(await run({ action: 'create', subject: 'Second', blockedBy: [1] }), 'Created #2: Second (pending)');

    await events.until((state) => state.session.todos.length === 2);
    await events.close();

    assert.equal(
      await run({ action: 'update', id: 1, status: 'in_progress', activeForm: 'working' }),
      'Updated #1 (pending → in_progress)',
    );
    assert.equal(await run({ action: 'delete', id: 2 }), 'Deleted #2: Second');
    assert.match((await run({ action: 'update', id: 99, status: 'completed' })) ?? '', /#99 not found/);

    const expected = [{ id: 1, subject: 'First', activeForm: 'working', status: 'in_progress', blockedBy: [] }];
    assert.deepEqual((await rig.snapshot(session.id)).session.todos, expected, 'tombstones stay off the wire');

    await rig.restart();
    assert.deepEqual((await rig.session(session.id)).todos, expected);

    for (const label of ['A', 'B', 'C']) {
      await rig.accepted(await rig.send(session.id, `${label} ${'lorem '.repeat(10_000)}`));
      await rig.settled(session.id);
    }

    const compact = await rig.api(`/v1/sessions/${session.id}/conversations/1/compact`, {});
    assert.equal(compact.status, 202, await compact.clone().text());

    // Idle with no failure is also the state before a compaction starts, so wait for Pi's summary marker too.
    const compacted = await waitFor(
      () => rig.snapshot(session.id),
      ({ session: current, history }) =>
        current.compaction === null &&
        current.compactionFailure === null &&
        history.entries[0]?.kind === 'native' &&
        history.entries[0].nativeKind === 'pi.compaction',
      60_000,
    );

    assert.equal(compacted.session.compactionFailure, null);
    assert.ok(
      rig.bodies.some((body) => body.includes('context summarization assistant')),
      'a summary request reached the model',
    );
    assert.deepEqual(compacted.session.todos, expected);
    assert.match((await run({ action: 'list' })) ?? '', /\[in_progress\] #1 First \(working\)/);
  } finally {
    await rig.close();
  }
});
