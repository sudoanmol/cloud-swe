import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionId } from '@cloud-swe/protocol';
import { fauxAssistantMessage, fauxThinking } from '@earendil-works/pi-ai/providers/faux';

import type { Sender } from '../../src/harness/said.ts';
import { call } from '../support/rig.ts';
import { runnerRig, says, saysCut } from '../support/runner-rig.ts';

const EMPTY = fauxAssistantMessage([], { stopReason: 'stop' });
const THOUGHT = fauxAssistantMessage([fauxThinking('What next?')], { stopReason: 'stop' });

const SESSION = SessionId.parse(crypto.randomUUID());

type Rig = Awaited<ReturnType<typeof runnerRig>>;

const notices = ({ transcript, conversationId }: Rig) =>
  transcript.entries(conversationId).flatMap((entry) => (entry.kind === 'notice' ? [entry.notice.text] : []));

test('an answer that was cut off, is empty or only thinks does not end the run: the model is asked to go on', async () => {
  for (const [unfinished, told] of [
    [saysCut('First I will'), /cut off at the output limit/],
    [EMPTY, /no text/],
    [THOUGHT, /no text/],
  ] as const) {
    await using rig = await runnerRig();
    let context = '';
    rig.answer(unfinished, (asked) => {
      context = JSON.stringify(asked.messages);

      return says('Done');
    });
    const { operationId } = rig.send();
    await rig.idle();

    assert.deepEqual([rig.asked(), rig.input(operationId)?.status], [2, 'done']);
    assert.match(context, told);
    assert.equal(context.includes('First I will'), unfinished.stopReason === 'length');
    // A provider refuses an answer that holds nothing but thoughts.
    assert.doesNotMatch(context, /What next/);
  }
});

test('news that asks for no answer may get none, but only at once and without a message of the person', async () => {
  const report: Sender = { from: { kind: 'report', sessionId: SESSION, title: 'Look', state: 'completed' } };
  const message: Sender = { from: { kind: 'message', sessionId: SESSION, title: 'Look' } };

  for (const [sender, first, asked] of [
    [report, EMPTY, 1],
    [report, saysCut('It says'), 2],
    [report, says('', call('none')), 3],
    [message, EMPTY, 2],
  ] as const) {
    await using rig = await runnerRig();
    rig.answer(first, ...(asked === 3 ? [EMPTY] : []), says('Done'));
    const { operationId } = rig.send('Found it', null, sender);
    await rig.idle();
    assert.deepEqual([rig.asked(), rig.input(operationId)?.status], [asked, 'done']);
  }
});

test('a chat that owes a report may not be silent about news: its last answer is the report', async () => {
  await using rig = await runnerRig();
  rig.store.db.sql.query('UPDATE sessions SET owes_report = 1 WHERE id = ?').run(rig.store.id);
  rig.answer(EMPTY, says('It is built'));
  const { operationId } = rig.send('Found it', null, {
    from: { kind: 'report', sessionId: SESSION, title: 'Look', state: 'completed' },
  });
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.input(operationId)?.status], [2, 'done']);
});

test('calls that are cut off again and again end the run as well', async () => {
  await using rig = await runnerRig();
  const cut = () => saysCut('Writing it', call('write', { path: 'long.txt' }));
  rig.answer(cut(), EMPTY, cut(), says('Never asked for'));
  const { operationId } = rig.send();
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.input(operationId)?.error?.code], [3, 'unfinished']);

  rig.answer(cut(), cut(), says('Done'));
  const next = rig.send();
  await rig.idle();
  assert.equal(rig.input(next.operationId)?.status, 'done');
});

test('after two such requests in a row the run fails, and says why', async () => {
  await using rig = await runnerRig();
  rig.answer(EMPTY, saysCut('I will'), THOUGHT, says('Never asked for'));
  const { operationId } = rig.send();
  await rig.idle();

  assert.equal(rig.asked(), 3);
  assert.equal(notices(rig).length, 2);
  const ended = rig.input(operationId);
  assert.deepEqual([ended?.status, ended?.error?.code], ['failed', 'unfinished']);

  // The next message starts the count again.
  rig.answer(EMPTY, EMPTY, says('Done'));
  const next = rig.send();
  await rig.idle();
  assert.equal(rig.input(next.operationId)?.status, 'done');
});

test('an answer that is cut off in a tool call counts too, and its results alone tell the model', async () => {
  await using rig = await runnerRig();
  const cut = () => saysCut('Writing it', call('write', { path: 'big' }));
  rig.answer(cut(), EMPTY, cut(), says('Never asked for'));
  const { operationId } = rig.send();
  await rig.idle();
  assert.equal(rig.asked(), 3);
  assert.equal(notices(rig).length, 1, 'only for the empty one');
  const ended = rig.input(operationId);
  assert.deepEqual([ended?.status, ended?.error?.code], ['failed', 'unfinished']);

  // A call that is whole starts the count again.
  rig.answer(cut(), cut(), says('', call('none')), cut(), cut(), says('Done'));
  const next = rig.send();
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.input(next.operationId)?.status], [9, 'done']);
});

test('what an empty answer cost is counted', async () => {
  await using rig = await runnerRig();
  rig.answer(EMPTY, says('Done'));
  rig.send();
  await rig.idle();
  const kept = rig.transcript
    .entries(rig.conversationId)
    .flatMap((entry) => (entry.kind === 'assistant' ? [entry.message.usage.totalTokens] : []));
  assert.equal(kept.length, 1);
  assert.ok(rig.transcript.usage().totalTokens > (kept[0] ?? 0));
});

test('a tool call starts the count again, and a restart does not', async () => {
  await using rig = await runnerRig();
  rig.answer(EMPTY, EMPTY, says('', call('none')), EMPTY, EMPTY, EMPTY, says('Never asked for'));
  const { operationId } = rig.send();
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.input(operationId)?.status], [6, 'failed']);

  const restarted = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  rig.answer(
    EMPTY,
    EMPTY,
    async () => {
      asked.resolve();
      await restarted.promise;

      return EMPTY;
    },
    EMPTY,
    says('Never asked for'),
  );
  const next = rig.send();
  await asked.promise;
  const restart = rig.restart();
  restarted.resolve();
  await restart;
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.input(next.operationId)?.status], [10, 'failed']);
});
