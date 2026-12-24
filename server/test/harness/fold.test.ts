import assert from 'node:assert/strict';
import test from 'node:test';

import type { Context } from '@earendil-works/pi-ai';

import type { Entry, ToolResult } from '../../src/harness/entries.ts';
import { foldedText, foldsDue } from '../../src/harness/fold.ts';
import type { Tool } from '../../src/harness/tools.ts';
import type { Call } from '../support/rig.ts';
import { runnerRig, says } from '../support/runner-rig.ts';

const LONG = Array.from({ length: 400 }, (_, line) => `line ${line} of the output`).join('\n');

/** A tool that answers with the text it is asked for, or with a long one. */
const echo: Tool = {
  name: 'echo',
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
async function shownAfter(ideas: ('fold' | 'dedupe')[], wait: number, calls: Call['arguments'][]) {
  const rig = await runnerRig([echo], { ideas });
  let shown: string[] = [];

  rig.answer(
    ...calls.map((args, index) => says('', { id: `call-${index}`, name: 'echo', arguments: args })),
    says('Done'),
    (context) => {
      shown = resultsIn(context);

      return says('Done again');
    },
  );

  // Answers carry the real time, so the clock starts there.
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
  const { rig, shown } = await shownAfter(['fold'], 6 * 60_000, different);
  await using _ = rig;

  assert.deepEqual(
    shown.map((text) => text.startsWith('[Old echo output, folded]')),
    [true, true, true, true, false, false, false, false],
  );

  const stored = rig.transcript
    .entries(rig.conversationId)
    .flatMap((entry) => (entry.kind === 'tool_result' ? [entry] : []));
  assert.deepEqual(stored[0]?.result.content, [{ type: 'text', text: different[0]?.say }]);
});

test('a chat the provider still has in its cache is not rewritten for a small saving', async () => {
  const { rig, shown } = await shownAfter(['fold'], 1000, different);
  await using _ = rig;
  assert.deepEqual(
    shown,
    different.map(({ say }) => say),
  );
});

test('a repeated result points to the first, which is then never folded', async () => {
  const { rig, shown } = await shownAfter(['fold', 'dedupe'], 6 * 60_000, [{}, {}, ...different]);
  await using _ = rig;
  assert.equal(shown[0], LONG);
  assert.equal(shown[1], '[The same as what your identical echo call returned.]');
  assert.match(shown[2] ?? '', /^\[Old echo output, folded\]/);
});

/** A chat of answers, each with the results of the calls it made at once. */
function chatOf(answers: Partial<ToolResult>[][]): Entry[] {
  let id = 0;
  const createdAt = new Date(0).toISOString();

  return answers.flatMap((results) => {
    const entryId = ++id;
    const calls = results.map(({ toolName = 'echo' }, index) => ({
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
          toolName: 'echo',
          content: [{ type: 'text' as const, text: LONG }],
          isError: false,
          diagnostics: [],
          ...result,
        },
      })),
    ];
  });
}

const folding = {
  // What Sonnet costs per million tokens.
  model: { id: 'some-model', cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  lastFold: 0,
  now: 0,
  warmedAt: 0,
  isCold: true,
  hasPointers: false,
};

test('results the model has not read yet are never folded', () => {
  const chat = chatOf([[{}, {}, {}], Array(10).fill({})]);
  assert.deepEqual(
    foldsDue(chat, folding).map(({ id }) => id),
    [2, 3, 4],
  );
});

test('a long chat the provider still has in its cache is folded once that pays', () => {
  const warm = { ...folding, isCold: false };
  assert.equal(foldsDue(chatOf(Array(40).fill([{}])), warm).length, 36);
  const short = chatOf(Array(16).fill([{}]));
  assert.equal(foldsDue(short, warm).length, 0);

  // Ten minutes later the cache is gone, unless it was kept alive for a command.
  const later = { ...warm, now: 10 * 60_000 };
  assert.equal(foldsDue(short, later).length, 12);
  assert.equal(foldsDue(short, { ...later, warmedAt: 9 * 60_000 }).length, 0);
});

test('a fold keeps what the agent is not given again, and says where the rest is', () => {
  const answer = `${LONG}\n[9 characters left out here. Read them: mcp_call with read: {"id": 7, "offset": 5}]\n${LONG}`;

  const folds = foldsDue(
    chatOf([
      [
        { toolName: 'read', instructions: [{ path: 'repo/web/AGENTS.md' }] },
        { toolName: 'skill' },
        { toolName: 'mcp_call', content: [{ type: 'text', text: answer }] },
        { toolName: 'bash', details: { log: '/tmp/some.log' } },
        ...Array(6).fill({}),
      ],
      [{}],
    ]),
    folding,
  );

  assert.deepEqual(
    folds.slice(0, 2).map(({ id }) => id),
    [4, 5],
  );
  assert.match(folds[0]?.text ?? '', /mcp_call with read: \{"id": 7, "offset": 5\}/);
  assert.match(folds[1]?.text ?? '', /^\[Old bash output, folded\. All of it: \/tmp\/some\.log\]/);
});

test('a chat that goes back remembers that it was folded', async () => {
  const { rig } = await shownAfter(['fold'], 6 * 60_000, different);
  await using _ = rig;
  const { transcript, conversationId } = rig;
  const upto = transcript.entries(conversationId).at(-1)?.id ?? 0;
  const { model } = transcript.requireConversation(conversationId);
  const fork = transcript.createConversation(model, { conversation: conversationId, upto });
  assert.ok(transcript.foldedAt(conversationId) > 0);
  assert.equal(transcript.foldedAt(fork), transcript.foldedAt(conversationId));
});
