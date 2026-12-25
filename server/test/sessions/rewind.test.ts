import assert from 'node:assert/strict';
import test from 'node:test';

import { type Entry, HistoryResponse, OperationReceipt } from '@cloud-swe/protocol';
import { z } from 'zod';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { askQuestion, call, model, option, refusal, userMessage, waitFor } from '../support/rig.ts';

const NOTE = 'Files and Git in the sandbox were not reverted';

const ids = (entries: readonly Entry[]): string[] => entries.map(({ id }) => id);

/** The entries a cut before `id` keeps. */
const entriesAbove = (entries: readonly Entry[], id: string) =>
  entries.slice(
    0,
    entries.findIndex((entry) => entry.id === id),
  );

/** The answer's text, so a request can be checked for what the model said in a turn. */
const reply = (turn: number) => `REPLY-${turn}-END`;

/** A model whose answers wait on `hold` and are numbered. */
function scripted(rig: Rig) {
  let turns = 0;
  const gates = { hold: Promise.resolve() };

  rig.setAnswer(async () => {
    await gates.hold;

    return modelAnswer(model.id, [], { text: reply(++turns) });
  });

  return gates;
}

const ToolUses = z.object({
  messages: z.array(
    z.object({ content: z.union([z.string(), z.array(z.object({ type: z.string(), id: z.string().optional() }))]) }),
  ),
});

/** The IDs of every tool call in a model request. */
const toolCalls = (body: string) =>
  ToolUses.parse(JSON.parse(body)).messages.flatMap(({ content }) =>
    Array.isArray(content) ? content.flatMap((block) => (block.type === 'tool_use' && block.id ? [block.id] : [])) : [],
  );

test('a rewind cuts the conversation, and the model continues from just above the cut', async () => {
  await using rig = await lifecycleRig();
  const gates = scripted(rig);
  let release = () => {};

  try {
    const session = await rig.create();
    const { receipt: keep } = await rig.run(session.id, 'KEEP-ONE');

    for (const text of ['CUT-TWO', 'CUT-THREE']) {
      await rig.run(session.id, text);
    }

    const old = (await rig.history(session.id)).entries;
    const cutAt = userMessage(old, 'CUT-TWO').id;
    const above = entriesAbove(old, cutAt);
    const { usage } = await rig.session(session.id);
    assert.ok(usage.totalTokens > 0);

    // A cut in the middle: the fork holds exactly the entries above it, and the old conversation is unchanged.
    const request = { operationId: crypto.randomUUID(), before: cutAt };
    const receipt = await rig.rewind(session.id, cutAt, request.operationId);
    const fork = receipt.conversationId;
    assert.notEqual(fork, rig.firstConversation(session.id));
    assert.equal(receipt.sessionId, session.id);
    assert.equal(receipt.action, 'rewind_conversation');
    const forked = (await rig.history(session.id, fork)).entries;
    assert.deepEqual(ids(forked), ids(above));
    assert.deepEqual((await rig.history(session.id)).entries, old);

    // The fork's copies keep how each kept message reached the agent, under the request that sent it.
    const marks = (entries: readonly Entry[]) =>
      entries.map((entry) => (entry.kind === 'message' ? entry.sent : undefined));

    assert.deepEqual(marks(forked), marks(above));
    assert.ok(
      marks(forked).some((sent) => sent?.operationId === keep.operationId && !sent.steered),
      'the kept message is marked',
    );

    const moved = await rig.session(session.id);
    assert.equal(moved.activeConversationId, fork);
    assert.equal(moved.run.kind, 'idle');
    assert.equal(moved.updatedAt, receipt.acceptedAt, 'going back counts as activity');
    assert.deepEqual(moved.usage, usage, 'what the cut part cost still counts');

    // The model never sees the cut part, and a cut of plain chat adds no note.
    await rig.run(session.id, 'AFTER-FOUR', undefined, fork);
    const body = rig.bodies.at(-1) ?? '';

    for (const seen of ['KEEP-ONE', reply(1), 'AFTER-FOUR']) assert.ok(body.includes(seen), seen);

    for (const cut of ['CUT-TWO', 'CUT-THREE', reply(2), reply(3), NOTE]) assert.equal(body.includes(cut), false, cut);

    // A retry returns the same receipt and cuts nothing more, also after a later message.
    const forkHistory = ids((await rig.history(session.id, fork)).entries);
    assert.deepEqual(await rig.rewind(session.id, cutAt, request.operationId), receipt);
    assert.equal((await rig.session(session.id)).activeConversationId, fork);
    assert.deepEqual(ids((await rig.history(session.id, fork)).entries), forkHistory);

    // Conflicts: the same ID with another entry; a message's ID for a rewind; a rewind's ID for a message and a cancel.
    for (const response of [
      await rig.rewindResponse(session.id, above[0]?.id ?? '', request.operationId),
      await rig.rewindResponse(session.id, forkHistory.at(-1) ?? '', keep.operationId, fork),
      await rig.send(session.id, 'reused', request.operationId, undefined, fork),
      await rig.cancel(session.id, keep.runId, request.operationId, fork),
    ]) {
      assert.deepEqual(await refusal(response), { status: 409, code: 'operation_conflict' });
    }

    // The old conversation is no longer active; an unknown entry, a cut one and an unknown conversation are 404.
    const notActive = await rig.rewindResponse(session.id, cutAt);
    assert.deepEqual(await refusal(notActive), { status: 409, code: 'conversation_not_active' });

    // Unknown conversation IDs (including non-canonical spellings) and unknown/cut entries are 404.
    for (const unknown of ['999', '01', 'abc']) {
      const path = rig.conversation(session.id, unknown);

      for (const response of [
        await rig.api(path + '/snapshot'),
        await rig.send(session.id, 'hello', undefined, undefined, unknown),
        await rig.rewindResponse(session.id, cutAt, undefined, unknown),
      ]) {
        assert.deepEqual(await refusal(response), { status: 404, code: 'conversation_not_found' });
      }
    }

    for (const before of ['999999', 'abc', cutAt]) {
      const response = await rig.rewindResponse(session.id, before, undefined, fork);
      assert.deepEqual(await refusal(response), { status: 404, code: 'entry_not_found' });
    }

    // A retry of an admitted message on the inactive conversation returns its receipt, but conflicts on the active one.
    assert.deepEqual(await rig.accepted(await rig.send(session.id, 'KEEP-ONE', keep.operationId)), keep);
    const foreignReplay = await rig.send(session.id, 'KEEP-ONE', keep.operationId, undefined, fork);
    assert.deepEqual(await refusal(foreignReplay), { status: 409, code: 'operation_conflict' });

    const receiptCheck = await rig.api(`/v1/sessions/${session.id}/operations/${keep.operationId}`);
    assert.equal(OperationReceipt.parse(await receiptCheck.json()).conversationId, rig.firstConversation(session.id));

    // A cursor is scoped to its conversation.
    const activePath = rig.conversation(session.id, fork);
    const page = HistoryResponse.parse(await (await rig.api(activePath + '/history?limit=1')).json());
    assert.ok(page.nextCursor);
    const cursor = '/history?limit=1&cursor=' + encodeURIComponent(page.nextCursor);
    assert.equal((await rig.api(activePath + cursor)).status, 200);
    const foreignCursor = await rig.api(rig.conversation(session.id) + cursor);
    assert.deepEqual(await refusal(foreignCursor), { status: 400, code: 'invalid_cursor' });

    // One authority: the old conversation refuses work, stays readable, and a run in the fork never shows in it.
    const oldPath = rig.conversation(session.id);

    for (const response of [
      await rig.send(session.id, 'not here'),
      await rig.cancel(session.id, keep.runId),
      await rig.api(oldPath + '/compact', {}),
    ]) {
      assert.deepEqual(await refusal(response), { status: 409, code: 'conversation_not_active' });
    }

    gates.hold = new Promise((resolve) => {
      release = resolve;
    });

    await rig.accepted(await rig.send(session.id, 'HOLD-FIVE', undefined, undefined, fork));
    await waitFor(
      () => rig.session(session.id),
      (current) => current.run.kind === 'running',
    );
    const oldSnapshot = await rig.snapshot(session.id);
    assert.equal(oldSnapshot.live.message, null);
    assert.deepEqual(oldSnapshot.live.tools, []);
    assert.deepEqual(ids(oldSnapshot.history.entries), ids(old));

    // Not idle: refused while running and with a queued message, and nothing changes.
    const runningCut = await rig.rewindResponse(session.id, forkHistory[0] ?? '', undefined, fork);
    assert.deepEqual(await refusal(runningCut), { status: 409, code: 'session_not_idle' });

    await rig.accepted(await rig.submit(session.id, { text: 'QUEUED-SIX', mode: 'followUp' }, fork));
    await waitFor(
      () => rig.session(session.id),
      (current) => current.pending.some(({ status }) => status === 'queued'),
    );
    const queuedCut = await rig.rewindResponse(session.id, forkHistory[0] ?? '', undefined, fork);
    assert.deepEqual(await refusal(queuedCut), { status: 409, code: 'session_not_idle' });
    assert.equal((await rig.session(session.id)).activeConversationId, fork);
    release();
    assert.equal((await rig.settled(session.id)).run.kind, 'completed');
    const afterRun = (await rig.history(session.id, fork)).entries;
    assert.ok(afterRun.length > forkHistory.length, 'the refused cuts removed nothing');

    // A cut before the latest user message.
    const latest = userMessage(afterRun, 'QUEUED-SIX').id;
    const second = await rig.rewind(session.id, latest, undefined, fork);
    assert.deepEqual(
      ids((await rig.history(session.id, second.conversationId)).entries),
      ids(entriesAbove(afterRun, latest)),
    );

    // A cut before the first entry leaves an empty conversation, where a message uses the same model.
    const first = (await rig.history(session.id, second.conversationId)).entries[0]?.id ?? '';
    const empty = await rig.rewind(session.id, first, undefined, second.conversationId);
    assert.deepEqual((await rig.history(session.id, empty.conversationId)).entries, []);
    assert.deepEqual((await rig.session(session.id)).model, session.model);
    await rig.run(session.id, 'FRESH-SEVEN', undefined, empty.conversationId);
    const fresh = z.object({ model: z.string() }).parse(JSON.parse(rig.bodies.at(-1) ?? ''));
    assert.equal(fresh.model, model.id);
    assert.equal((rig.bodies.at(-1) ?? '').includes('KEEP-ONE'), false);

    // A restart keeps the active conversation and the receipt replay.
    await rig.restart();
    assert.equal((await rig.session(session.id)).activeConversationId, empty.conversationId);
    assert.deepEqual(await rig.rewind(session.id, cutAt, request.operationId), receipt);
    assert.deepEqual(await rig.rewind(session.id, first, empty.operationId, second.conversationId), empty);
    assert.equal((await rig.session(session.id)).activeConversationId, empty.conversationId);
  } finally {
    release();
  }
});

test('a cut inside a tool round keeps a well-formed request and files-kept note, and removes cut questions', async () => {
  await using rig = await lifecycleRig();
  const ask = (question: string) => askQuestion({ question, header: 'Pick', options: [option('Yes'), option('No')] });

  // Tool round cut: the missing tool result is filled in, and the model once that files were not reverted.
  const toolSession = await rig.create();
  await rig.run(toolSession.id, 'Run it', rig.bash('printf tool-round'));

  const old = (await rig.history(toolSession.id)).entries;
  const result = old.find((entry) => entry.kind === 'tool');
  assert.ok(result, 'the bash result');
  const { conversationId: toolFork } = await rig.rewind(toolSession.id, result.id);

  await rig.run(toolSession.id, 'After the cut', undefined, toolFork);
  const toolBody = rig.bodies.at(-1) ?? '';

  const calls = toolCalls(toolBody);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    toolResults(toolBody).map(({ callId }) => callId),
    calls,
  );
  assert.equal(toolBody.split(NOTE).length - 1, 1);
  assert.equal(JSON.stringify(await rig.snapshot(toolSession.id, toolFork)).includes(NOTE), false);

  // Cut removes questions asked in the cut part and keeps earlier ones.
  const session = await rig.create();
  const questionPath = (id: string) => `/v1/sessions/${session.id}/questions/${id}`;

  for (const [text, question] of [
    ['KEPT-ASK', 'Kept question?'],
    ['CUT-ASK', 'Cut question?'],
  ] as const) {
    await rig.run(session.id, text, ask(question));
  }

  const [kept, cut] = (await rig.session(session.id)).questions;
  assert.ok(kept?.state === 'pending' && cut?.state === 'pending');
  await waitFor(
    () => rig.row(session.id),
    (current) => current?.openRequests === 2,
  );

  const cutAt = userMessage((await rig.history(session.id)).entries, 'CUT-ASK').id;
  const { conversationId } = await rig.rewind(session.id, cutAt);
  assert.deepEqual(
    (await rig.session(session.id)).questions.map(({ id }) => id),
    [kept.id],
  );
  await waitFor(
    () => rig.row(session.id),
    (current) => current?.openRequests === 1 && current.activeConversationId === conversationId,
  );

  const gone = await rig.api(questionPath(cut.id), { decline: true });
  assert.deepEqual(await refusal(gone), { status: 404, code: 'question_not_found' });

  const length = (await rig.history(session.id, conversationId)).entries.length;
  assert.equal((await rig.api(questionPath(kept.id), { decline: true })).status, 200);
  await waitFor(
    () => rig.history(session.id, conversationId),
    ({ entries }) => entries.length > length,
  );
  assert.equal((await rig.settled(session.id)).run.kind, 'completed');
  const body = rig.bodies.at(-1) ?? '';
  assert.ok(body.includes('Kept question?'));
  assert.equal(body.includes('Cut question?'), false);
  assert.deepEqual(
    (await rig.session(session.id)).questions.map(({ id, state }) => [id, state]),
    [[kept.id, 'declined']],
  );
});

test('a rewind takes the todo list back, and a cut background command alone adds the files-kept note', async () => {
  await using rig = await lifecycleRig();

  const add = (subject: string) => call('todo', { action: 'create', subject });

  const { id } = await rig.create();
  await rig.run(id, 'KEEP', add('Kept'));
  const { todos } = await rig.session(id);

  const background = call('bash_background', { command: 'true' });
  await rig.run(id, 'CUT', [add('Cut'), background]);
  assert.equal((await rig.session(id)).todos.length, todos.length + 1);

  const cutAt = userMessage((await rig.history(id)).entries, 'CUT').id;
  const { conversationId } = await rig.rewind(id, cutAt);
  assert.deepEqual((await rig.session(id)).todos, todos);

  await rig.run(id, 'AFTER', undefined, conversationId);
  assert.ok(rig.bodies.at(-1)?.includes(NOTE));
});
