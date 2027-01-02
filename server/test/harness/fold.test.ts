import assert from 'node:assert/strict';
import test from 'node:test';

import { WorkspaceId } from '@cloud-swe/protocol';
import type { Context } from '@earendil-works/pi-ai';

import type { Entry, ToolResult } from '../../src/harness/entries.ts';
import { foldedText, foldsDue } from '../../src/harness/fold.ts';
import type { Tool } from '../../src/harness/tools.ts';
import { userSaid } from '../support/fakes.ts';
import type { Call } from '../support/rig.ts';
import { runnerRig, says } from '../support/runner-rig.ts';

const LONG = Array.from({ length: 400 }, (_, line) => `line ${line} of the output`).join('\n');

/** A tool that answers with the text it is asked for, or with a long one. */
const search: Tool = {
  name: 'web_search',
  description: 'Says it',
  parameters: { type: 'object', properties: {} },
  run: async ({ arguments: { say } }) => ({ output: typeof say === 'string' ? say : LONG }),
};

/** What the model read of each tool result, in order. */
const resultsIn = ({ messages }: Context) =>
  messages.flatMap((message) =>
    message.role === 'toolResult'
      ? [message.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')]
      : [],
  );

/** A chat whose calls have run, and what the model is shown with the next message after a wait. */
async function shownAfter(wait: number, calls: Call['arguments'][]) {
  const rig = await runnerRig([search]);
  let shown: string[] = [];

  rig.answer(
    ...calls.map((args, index) => says('', { id: `call-${index}`, name: 'web_search', arguments: args })),
    says('Done'),
    (context) => {
      shown = resultsIn(context);

      return says('Done again');
    },
  );

  // oxlint-disable-next-line tests/no-wall-clock -- seeds TestClock to match real timestamps on scripted answers.
  await rig.pass(Date.now());
  rig.send();
  await rig.idle();
  await rig.pass(wait);
  rig.send();
  await rig.idle();

  return { rig, shown };
}

const different = Array.from({ length: 8 }, (_, index) => ({ say: `${index}\n${LONG}` }));

test('a fold keeps the start, the end and the lines that say how it went', () => {
  const lines = [...Array(50).fill('compiling'), 'error: no such file', ...Array(50).fill('linking'), 'exit 1'];

  assert.equal(
    foldedText(lines.join('\n'), '[Folded]'),
    [
      '[Folded]',
      'compiling',
      'compiling',
      '… 48 lines left out …',
      'error: no such file',
      '… 48 lines left out …',
      'linking',
      'linking',
      'exit 1',
    ].join('\n'),
  );

  assert.equal(foldedText('one\ntwo\nthree\nfour\nfive\nsix', '[Folded]'), undefined);
});

test('old output is folded once the provider has forgotten the chat, and the app still has all of it', async () => {
  const { rig, shown } = await shownAfter(6 * 60_000, different);
  await using _ = rig;

  assert.deepEqual(
    shown.map((text) => text.startsWith('[Old web_search output, folded]')),
    [true, true, true, true, false, false, false, false],
  );

  const stored = rig.transcript
    .entries(rig.conversationId)
    .flatMap((entry) => (entry.kind === 'tool_result' ? [entry] : []));
  assert.deepEqual(stored[0]?.result.content, [{ type: 'text', text: different[0]?.say }]);
});

test('a chat the provider still has in its cache is not rewritten', async () => {
  const { rig, shown } = await shownAfter(1000, different);
  await using _ = rig;
  assert.deepEqual(
    shown,
    different.map(({ say }) => say),
  );
});

/** A chat of answers, each with the results of the calls it made at once. */
function chatOf(answers: Partial<ToolResult>[][]): Entry[] {
  let id = 0;
  const createdAt = new Date(0).toISOString();

  return answers.flatMap((results) => {
    const entryId = ++id;
    const calls = results.map(({ toolName = 'web_search' }, index) => ({
      id: `call-${index}`,
      name: toolName,
      arguments: { path: 'a' },
    }));

    return [
      { id: entryId, createdAt, kind: 'assistant' as const, message: { ...says('', ...calls), model: 'some-model' } },
      ...results.map((result, index) => ({
        id: ++id,
        createdAt,
        kind: 'tool_result' as const,
        call: { entryId, callId: `call-${index}` },
        result: {
          toolName: 'web_search',
          content: [{ type: 'text' as const, text: LONG }],
          isError: false,
          diagnostics: [],
          ...result,
        },
      })),
    ];
  });
}

const folding = { model: { provider: 'faux', id: 'some-model' }, now: 0, warmedAt: 0, isCold: true, replacedAfter: 0 };

test('results the model has not read yet are never folded', () => {
  const chat = chatOf([[{}, {}, {}], Array(10).fill({})]);
  assert.deepEqual(
    foldsDue(chat, folding).map(({ id }) => id),
    [2, 3, 4],
  );
});

test('a chat is folded when the provider has forgotten it, not while a command kept it alive', () => {
  const chat = chatOf(Array(16).fill([{}]));
  const foldsAt = (state: Partial<typeof folding>) => foldsDue(chat, { ...folding, isCold: false, ...state }).length;
  assert.equal(foldsAt({}), 0);
  assert.equal(foldsAt({ now: 10 * 60_000 }), 12);
  assert.equal(foldsAt({ now: 10 * 60_000, warmedAt: 9 * 60_000 }), 0);
  // Another model has a cache of its own.
  assert.equal(foldsAt({ model: { provider: 'faux', id: 'other-model' } }), 12);
  assert.equal(foldsAt({ model: { provider: 'other', id: 'some-model' } }), 12);
});

test('a fold keeps what the agent cannot get again, and says where the rest is', () => {
  const said = (text: string) => [{ type: 'text' as const, text }];
  const page = said(`Prices\nhttps://example.com\n\nAnswer: Two plans:\n- Free\n- Pro\n\n${LONG}`);

  const folds = foldsDue(
    chatOf([
      [
        { toolName: 'read', instructions: [{ path: 'repo/web/AGENTS.md' }] },
        { toolName: 'skill' },
        { toolName: 'web_fetch', content: page },
        { toolName: 'bash_output', details: { log: '/tmp/some.log' } },
        { toolName: 'tool_call', content: said(`Made ticket 12\n${LONG}\nRead them: tool_call with read: {"id": 7}`) },
        { toolName: 'delegate_task' },
        { toolName: 'thread_read' },
        ...Array(6).fill({}),
      ],
      [{}],
    ]),
    folding,
  );

  assert.deepEqual(
    folds.slice(0, 3).map(({ id }) => id),
    [4, 5, 8],
  );
  assert.match(folds[0]?.text ?? '', /\nAnswer: Two plans:\n- Free\n- Pro\n… 398 lines left out …\n/);
  assert.match(folds[1]?.text ?? '', /^\[Old bash_output output, folded\. All of it: \/tmp\/some\.log\]/);
});

test('what came from a sandbox that is gone is read in full again, and never folded', async () => {
  const { rig } = await shownAfter(6 * 60_000, different);
  await using _ = rig;
  const { store, transcript, conversationId } = rig;
  const isFolded = () => transcript.context(conversationId).map((entry) => 'folded' in entry);
  assert.ok(isFolded().includes(true));

  store.rebindWorkspace(WorkspaceId.parse(crypto.randomUUID()), 'It is a new, empty sandbox');
  assert.ok(!isFolded().includes(true));

  const last = transcript.newest(conversationId, 'assistant')?.id ?? 0;
  let shown: string[] = [];

  rig.answer(
    ...different.map((args, index) => says('', { id: `new-${index}`, name: 'web_search', arguments: args })),
    says('Done'),
    (context) => {
      shown = resultsIn(context);

      return says('Done again');
    },
  );
  rig.send();
  await rig.idle();
  await rig.pass(6 * 60_000);
  rig.send();
  await rig.idle();

  assert.ok(transcript.foldedAt(conversationId) > last);
  assert.deepEqual(
    shown.map((text) => text.startsWith('[Old web_search output, folded]')),
    [...Array(8).fill(false), ...Array(4).fill(true), ...Array(4).fill(false)],
  );
});

test('a chat that goes back remembers that it was folded', async () => {
  const { rig } = await shownAfter(6 * 60_000, different);
  await using _ = rig;
  const { transcript, conversationId } = rig;
  const upto = transcript.entries(conversationId).at(-1)?.id ?? 0;
  const { model } = transcript.requireConversation(conversationId);
  const fork = transcript.createConversation(model, { conversation: conversationId, upto });
  assert.ok(transcript.foldedAt(conversationId) > 0);
  assert.equal(transcript.foldedAt(fork), transcript.foldedAt(conversationId));
});

test('nothing is folded when a summary comes next, which reads the chat from the cache', async () => {
  const { rig } = await shownAfter(0, different);
  await using _ = rig;
  rig.answer(says('What was said'), says('Done'));
  rig.send('words '.repeat(180_000));
  await rig.idle();
  assert.equal(rig.transcript.newest(rig.conversationId, 'compaction')?.kind, 'compaction');
  assert.equal(rig.transcript.foldedAt(rig.conversationId), 0);
});

/** A chat of eight results of so many characters, whose newest answer the provider counted as `counted` tokens. */
async function countedChat(sizes: number[], counted: number) {
  const rig = await runnerRig([search]);
  const { transcript, conversationId } = rig;
  transcript.append(conversationId, { kind: 'user', user: userSaid('Go') });

  for (const [index, size] of sizes.entries()) {
    const message = says('', { id: `call-${index}`, name: 'web_search', arguments: {} });
    const { id } = transcript.append(conversationId, { kind: 'assistant', message });
    const text = 'some words\n'.repeat(size / 11);
    transcript.append(conversationId, {
      kind: 'tool_result',
      call: { entryId: id, callId: `call-${index}` },
      result: { toolName: 'web_search', content: [{ type: 'text', text }], isError: false, diagnostics: [] },
    });
  }

  const last = says('Done');
  const usage = { ...last.usage, input: counted, totalTokens: counted };
  transcript.append(conversationId, { kind: 'assistant', message: { ...last, usage } });
  rig.answer(says('An answer'), says('An answer'));
  rig.send();
  await rig.idle();

  return rig;
}

test('folding spares a chat that got too long its summary when that is enough, as the provider counts', async () => {
  // About 150,000 tokens as we estimate them, which the provider counts as 195,000. The limit is 183,616.
  await using enough = await countedChat([...Array(4).fill(110_000), ...Array(4).fill(21_000)], 195_000);
  assert.ok(enough.transcript.foldedAt(enough.conversationId) > 0);
  assert.equal(enough.transcript.newest(enough.conversationId, 'compaction'), undefined);

  // By our estimate alone this one would be short enough too.
  await using dense = await countedChat([...Array(4).fill(5500), ...Array(4).fill(125_500)], 195_000);
  assert.equal(dense.transcript.newest(dense.conversationId, 'compaction')?.kind, 'compaction');
});

test('what a summary kept as it is stays so until the model has answered over it', () => {
  const [first, ...rest] = chatOf(Array(16).fill([{}]));
  assert.ok(first);
  const { usage } = says('');
  const compaction = { summary: 'What was said', firstKept: first.id, reason: 'threshold' as const };
  const { createdAt } = first;
  const kept: Entry[] = [{ id: 100, createdAt, kind: 'compaction', compaction, usage }, first, ...rest];
  const later = { ...folding, isCold: false, now: 10 * 60_000 };
  assert.deepEqual(foldsDue(kept, later), []);
  const answer = { id: 101, createdAt, kind: 'assistant' as const, message: { ...says('Done'), model: 'some-model' } };
  assert.equal(foldsDue([...kept, answer], later).length, 12);
});

test('OpenAI keeps a chat in its cache for longer', () => {
  const chat = chatOf(Array(16).fill([{}])).map((entry) =>
    entry.kind === 'assistant'
      ? { ...entry, message: { ...entry.message, provider: 'openai', api: 'openai-responses' } }
      : entry,
  );
  const foldsAfter = (minutes: number) => {
    const model = { provider: 'openai', id: 'some-model' };

    return foldsDue(chat, { ...folding, model, isCold: false, now: minutes * 60_000 }).length;
  };
  assert.deepEqual([foldsAfter(20), foldsAfter(31)], [0, 12]);
});
