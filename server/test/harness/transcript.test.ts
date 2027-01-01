import assert from 'node:assert/strict';
import test from 'node:test';

import { fauxAssistantMessage, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';

import { Inputs } from '../../src/harness/inputs.ts';
import { Live } from '../../src/harness/live.ts';
import type { SessionStore } from '../../src/harness/session-store.ts';
import type { Transcript } from '../../src/harness/store.ts';
import { sessionProjection } from '../../src/sessions/projection.ts';
import { conversationState, history } from '../../src/sessions/transcript.ts';
import { MODEL, storedSession, transcriptOf, userSaid } from '../support/fakes.ts';

const say = (transcript: Transcript, conversation: number, text: string) =>
  transcript.append(conversation, { kind: 'user', user: userSaid(text) }).id;

const texts = (transcript: Transcript, conversation: number) =>
  transcript.entries(conversation).map((entry) => (entry.kind === 'user' ? entry.user.text : entry.kind));

/** What a client is shown of the conversation. */
function shown(store: SessionStore, transcript: Transcript) {
  const host = { store, transcript, inputs: new Inputs(store.db, store.id, transcript) };
  const page = history(host, store.requireSession().conversationId, { limit: 100 });
  assert.ok(page.ok);

  return page.value.entries;
}

test('a fork of a fork shows what each before it held up to its cut, and nothing added to them later', () => {
  const store = storedSession();
  const transcript = transcriptOf(store);
  const first = store.requireSession().conversationId;
  const one = say(transcript, first, 'one');
  say(transcript, first, 'two');

  const second = transcript.createConversation(MODEL, { conversation: first, upto: one });
  const three = say(transcript, second, 'three');
  say(transcript, second, 'four');

  const third = transcript.createConversation(MODEL, { conversation: second, upto: three });
  say(transcript, third, 'five');
  say(transcript, first, 'late');

  // Cut inside what it only shares: before anything the fork itself added.
  const early = transcript.createConversation(MODEL, { conversation: third, upto: one });

  assert.deepEqual(texts(transcript, first), ['one', 'two', 'late']);
  assert.deepEqual(texts(transcript, second), ['one', 'three', 'four']);
  assert.deepEqual(texts(transcript, third), ['one', 'three', 'five']);
  assert.deepEqual(texts(transcript, early), ['one']);
  assert.equal(transcript.entry(third, three)?.id, three);
  assert.equal(transcript.entry(early, three), undefined);
  store.db.close();
});

test('the model reads the newest summary and what came after the part it stands for', () => {
  const store = storedSession();
  const transcript = transcriptOf(store);
  const { conversationId } = store.requireSession();
  const { usage } = fauxAssistantMessage('');

  const summarize = (summary: string, firstKept: number) =>
    transcript.append(conversationId, {
      kind: 'compaction',
      compaction: { summary, firstKept, reason: 'threshold' },
      usage,
    });

  say(transcript, conversationId, 'one');
  const two = say(transcript, conversationId, 'two');
  summarize('first', two);
  const three = say(transcript, conversationId, 'three');
  const fork = transcript.createConversation(MODEL, { conversation: conversationId, upto: three });
  summarize('second', three);

  const read = (conversation: number) =>
    transcript
      .context(conversation)
      .map((entry) =>
        entry.kind === 'user' ? entry.user.text : entry.kind === 'compaction' && entry.compaction.summary,
      );

  assert.deepEqual(read(conversationId), ['second', 'three']);
  assert.deepEqual(read(fork), ['first', 'two', 'three'], 'a fork from before the second summary');
  store.db.close();
});

test('nothing a model writes can keep a chat from being shown', () => {
  const store = storedSession();
  const transcript = transcriptOf(store);
  const { conversationId } = store.requireSession();
  const answer = (...content: Parameters<typeof fauxAssistantMessage>[0] & object[]) =>
    transcript.append(conversationId, { kind: 'assistant', message: fauxAssistantMessage(content) });

  answer(fauxThinking('Before [Reasoning redacted]'), fauxToolCall('x'.repeat(257), {}), fauxToolCall('read', {}));
  answer(fauxToolCall('', {}));
  answer();
  const [first, ...others] = shown(store, transcript);

  assert.ok(first?.kind === 'message');
  assert.deepEqual(
    first.content.map((block) => (block.kind === 'tool_call' ? block.name : block.kind === 'reasoning' && block.text)),
    ['Before ', 'read'],
  );
  assert.equal(others.length, 2);

  // Nor while the calls still run.
  const live = new Live();
  for (const [callId, name] of [
    ['1', ''],
    ['2', 'x'.repeat(257)],
    ['x'.repeat(1025), 'read'],
    [`call|${'x'.repeat(400)}`, 'read'],
  ] as const)
    live.setCall({ ref: { entryId: 1, callId }, name, arguments: {} });
  const host = {
    store,
    transcript,
    inputs: new Inputs(store.db, store.id, transcript),
    live,
    workspaces: { waitOf: () => undefined, sleepsAt: () => undefined },
  };
  const { tools } = conversationState(host, sessionProjection(host, 'running'), conversationId, []).snapshot().live;
  assert.deepEqual(
    tools.map(({ name, toolCallId }) => [name, toolCallId.length]),
    [['read', 405]],
  );
  store.db.close();
});
