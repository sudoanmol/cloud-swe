/**
 * Path: server/test/rewind.test.ts
 * Used by: bun run test.
 * Purpose: Going back in a conversation over the public route: conversation addressing, unknown IDs, inactive-conversation isolation and cursor checks, what the fork holds (its messages' sent marks included) and what the model sees, cuts inside a tool round, retries and conflicts, refusals while not idle, the files-kept note, cut requests, and restarts.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, type Entry, HistoryResponse, ListSessionsResponse, OperationReceipt } from '@cloud-swe/protocol';
import { z } from 'zod';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { model, waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

const NOTE = 'Files and Git in the sandbox were not reverted';

const code = async (response: Response) => ApiError.parse(await response.json()).error.code;

const ids = (entries: readonly Entry[]): string[] => entries.map(({ id }) => id);

/** The entries a cut before `id` keeps. */
const entriesAbove = (entries: readonly Entry[], id: string) =>
  entries.slice(
    0,
    entries.findIndex((entry) => entry.id === id),
  );

/** The ID of the user message whose text starts with `text`. */
function userEntry(entries: readonly Entry[], text: string): string {
  const found = entries.find(
    (entry) =>
      entry.kind === 'message' &&
      entry.role === 'user' &&
      entry.content.some((block) => 'text' in block && block.text.startsWith(text)),
  );

  assert.ok(found, `a user message "${text}"`);

  return found.id;
}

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

test(
  'a rewind cuts the conversation, and the model continues from just above the cut',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const gates = scripted(rig);
    let release = () => {};

    try {
      const session = await rig.create();
      const keep = await rig.accepted(await rig.send(session.id, 'KEEP-ONE'));
      await rig.settled(session.id);

      for (const text of ['CUT-TWO', 'CUT-THREE']) {
        await rig.accepted(await rig.send(session.id, text));
        await rig.settled(session.id);
      }

      const old = (await rig.history(session.id)).entries;
      const cutAt = userEntry(old, 'CUT-TWO');
      const above = entriesAbove(old, cutAt);

      // A cut in the middle: the fork holds exactly the entries above it, and the old conversation is unchanged.
      const request = { operationId: crypto.randomUUID(), before: cutAt };
      const receipt = await rig.rewind(session.id, cutAt, request.operationId);
      const fork = receipt.conversationId;
      assert.notEqual(fork, '1');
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

      // The model never sees the cut part, and a cut of plain chat adds no note.
      await rig.accepted(await rig.send(session.id, 'AFTER-FOUR', undefined, undefined, fork));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      const body = rig.bodies.at(-1) ?? '';

      for (const seen of ['KEEP-ONE', reply(1), 'AFTER-FOUR']) assert.ok(body.includes(seen), seen);

      for (const cut of ['CUT-TWO', 'CUT-THREE', reply(2), reply(3), NOTE])
        assert.equal(body.includes(cut), false, cut);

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
        await rig.api(rig.conversation(session.id, fork) + '/cancel', {
          operationId: request.operationId,
          runId: keep.runId,
        }),
      ]) {
        assert.equal(response.status, 409);
        assert.equal(await code(response), 'operation_conflict');
      }

      // The old conversation is no longer active; an unknown entry, a cut one and an unknown conversation are 404.
      const notActive = await rig.rewindResponse(session.id, cutAt);
      assert.equal(notActive.status, 409);
      assert.equal(await code(notActive), 'conversation_not_active');

      // Unknown conversation IDs (including non-canonical spellings) and unknown/cut entries are 404.
      for (const unknown of ['999', '01', 'abc']) {
        const path = rig.conversation(session.id, unknown);

        for (const response of [
          await rig.api(path + '/snapshot'),
          await rig.api(path + '/messages', { operationId: crypto.randomUUID(), text: 'hello' }),
          await rig.rewindResponse(session.id, cutAt, undefined, unknown),
        ]) {
          assert.equal(response.status, 404);
          assert.equal(await code(response), 'conversation_not_found');
        }
      }

      for (const before of ['999999', 'abc', cutAt]) {
        const response = await rig.rewindResponse(session.id, before, undefined, fork);
        assert.equal(response.status, 404);
        assert.equal(await code(response), 'entry_not_found');
      }

      // A retry of an admitted message on the inactive conversation returns its receipt, but conflicts on the active one.
      assert.deepEqual(await rig.accepted(await rig.send(session.id, 'KEEP-ONE', keep.operationId)), keep);
      const foreignReplay = await rig.send(session.id, 'KEEP-ONE', keep.operationId, undefined, fork);
      assert.equal(foreignReplay.status, 409);
      assert.equal(await code(foreignReplay), 'operation_conflict');

      const receiptCheck = await rig.api(`/v1/sessions/${session.id}/operations/${keep.operationId}`);
      assert.equal(OperationReceipt.parse(await receiptCheck.json()).conversationId, '1');

      // A cursor is scoped to its conversation.
      const activePath = rig.conversation(session.id, fork);
      const page = HistoryResponse.parse(await (await rig.api(activePath + '/history?limit=1')).json());
      assert.ok(page.nextCursor);
      const cursor = '/history?limit=1&cursor=' + encodeURIComponent(page.nextCursor);
      assert.equal((await rig.api(activePath + cursor)).status, 200);
      const foreignCursor = await rig.api(rig.conversation(session.id) + cursor);
      assert.equal(foreignCursor.status, 400);
      assert.equal(await code(foreignCursor), 'invalid_cursor');

      // One authority: the old conversation refuses work, stays readable, and a run in the fork never shows in it.
      const oldPath = rig.conversation(session.id);

      for (const response of [
        await rig.send(session.id, 'not here'),
        await rig.api(oldPath + '/cancel', { operationId: crypto.randomUUID(), runId: keep.runId }),
        await rig.api(oldPath + '/compact', {}),
      ]) {
        assert.equal(response.status, 409);
        assert.equal(await code(response), 'conversation_not_active');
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
      assert.equal(runningCut.status, 409);
      assert.equal(await code(runningCut), 'session_not_idle');

      const queued = await rig.api(rig.conversation(session.id, fork) + '/messages', {
        operationId: crypto.randomUUID(),
        text: 'QUEUED-SIX',
        mode: 'followUp',
      });

      await rig.accepted(queued);
      await waitFor(
        () => rig.session(session.id),
        (current) => current.pending.some(({ status }) => status === 'queued'),
      );
      const queuedCut = await rig.rewindResponse(session.id, forkHistory[0] ?? '', undefined, fork);
      assert.equal(queuedCut.status, 409);
      assert.equal(await code(queuedCut), 'session_not_idle');
      assert.equal((await rig.session(session.id)).activeConversationId, fork);
      release();
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      const afterRun = (await rig.history(session.id, fork)).entries;
      assert.ok(afterRun.length > forkHistory.length, 'the refused cuts removed nothing');

      // A cut before the latest user message.
      const latest = userEntry(afterRun, 'QUEUED-SIX');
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
      await rig.accepted(await rig.send(session.id, 'FRESH-SEVEN', undefined, undefined, empty.conversationId));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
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
      await rig.close();
    }
  },
);

test(
  'a cut inside a tool round keeps a well-formed request and files-kept note, and removes cut questions',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const option = (label: string) => ({ label, description: `About ${label}` });

    const ask = (question: string) => ({
      id: crypto.randomUUID(),
      name: 'ask_user_question',
      arguments: { questions: [{ question, header: 'Pick', options: [option('Yes'), option('No')] }] },
    });

    try {
      // Tool round cut: Pi fills in the missing tool result and tells the model once that files were not reverted.
      const toolSession = await rig.create();
      await rig.accepted(await rig.send(toolSession.id, 'Run it', undefined, rig.bash('printf tool-round')));
      assert.equal((await rig.settled(toolSession.id)).run.kind, 'completed');

      const old = (await rig.history(toolSession.id)).entries;
      const result = old.find((entry) => entry.kind === 'tool');
      assert.ok(result, 'the bash result');
      const { conversationId: toolFork } = await rig.rewind(toolSession.id, result.id);

      await rig.accepted(await rig.send(toolSession.id, 'After the cut', undefined, undefined, toolFork));
      assert.equal((await rig.settled(toolSession.id)).run.kind, 'completed');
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

      const row = async () =>
        ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions.find(
          ({ id }) => id === session.id,
        );

      for (const [text, question] of [
        ['KEPT-ASK', 'Kept question?'],
        ['CUT-ASK', 'Cut question?'],
      ] as const) {
        await rig.accepted(await rig.send(session.id, text, undefined, ask(question)));
        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      }

      const [kept, cut] = (await rig.session(session.id)).questions;
      assert.ok(kept?.state === 'pending' && cut?.state === 'pending');
      await waitFor(row, (current) => current?.openRequests === 2);

      const cutAt = userEntry((await rig.history(session.id)).entries, 'CUT-ASK');
      const { conversationId } = await rig.rewind(session.id, cutAt);
      assert.deepEqual(
        (await rig.session(session.id)).questions.map(({ id }) => id),
        [kept.id],
      );
      await waitFor(row, (current) => current?.openRequests === 1 && current.activeConversationId === conversationId);

      const gone = await rig.api(questionPath(cut.id), { decline: true });
      assert.equal(gone.status, 404);
      assert.equal(await code(gone), 'question_not_found');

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
    } finally {
      await rig.close();
    }
  },
);
