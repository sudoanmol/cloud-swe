import assert from 'node:assert/strict';
import test from 'node:test';

import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { z } from 'zod';

import { summaryRequest } from '../../src/harness/compactor.ts';
import { worthCompacting } from '../../src/harness/context.ts';
import type { RunModel } from '../../src/harness/store.ts';
import { defineTool } from '../../src/harness/tools.ts';
import { sessionModels } from '../../src/sessions/pi-models.ts';
import { providers, type Said } from '../support/providers.ts';
import { call, waitFor } from '../support/rig.ts';
import { refuses, runnerRig, says, saysCut } from '../support/runner-rig.ts';
import { answerFetch, realFetch } from '../support/server.ts';

/** A chat with enough in it for a summary. */
async function longChat() {
  const rig = await runnerRig();

  for (const text of ['old', 'new'])
    rig.transcript.append(rig.conversationId, {
      kind: 'user',
      user: { text: `${text} ${'words '.repeat(15_000)}`, attachments: [], steered: false },
    });

  const compact = () => {
    rig.inputs.startCompaction(rig.conversationId, 'manual');
    rig.wake();
  };

  const summary = () => {
    const newest = rig.transcript.newest(rig.conversationId, 'compaction');

    return newest?.kind === 'compaction' ? newest.compaction.summary : undefined;
  };

  return { ...rig, compact, summary };
}

test('a summary the model was too busy for is asked for again, as an answer is', async () => {
  await using rig = await longChat();
  rig.answer(refuses('overloaded'), refuses('rate_limited'), says('What was said'));
  rig.compact();
  await rig.pass(await rig.retryIn());
  await rig.pass(await rig.retryIn());
  await rig.idle();

  assert.equal(rig.inputs.compaction(rig.conversationId), undefined);
  assert.equal(rig.summary(), 'What was said');
});

test('a summary asked for by hand gives up after three more tries', async () => {
  await using rig = await longChat();
  rig.answer(...Array.from({ length: 4 }, () => refuses('overloaded')), says('Never asked for'));
  rig.compact();
  for (let tries = 0; tries < 3; tries++) await rig.pass(await rig.retryIn());
  await rig.idle();
  assert.deepEqual([rig.asked(), rig.inputs.compaction(rig.conversationId)], [4, undefined]);
});

test('a chat that is one long message has nothing to summarize', () => {
  const user = { text: 'words '.repeat(60_000), attachments: [], steered: false };
  assert.equal(worthCompacting([{ id: 1, createdAt: '', kind: 'user', user }]), false);
});

test('a summary that reaches the output limit is kept, and says so', async () => {
  await using rig = await longChat();
  rig.answer(saysCut('What was'));
  rig.compact();
  await rig.idle();
  assert.equal(rig.summary(), 'What was\n[The summary was cut off here.]');
});

test('a stop ends a summary too, and it is not paid for again', async () => {
  await using rig = await longChat();
  let asked: AbortSignal | undefined;

  rig.answer(async (_context, options) => {
    asked = options?.signal;
    await waitFor(() => asked?.aborted, Boolean);

    return says('Too late');
  }, says('Again'));

  const { runId, operationId } = rig.send();
  rig.compact();
  await waitFor(() => asked);
  await rig.stop(runId);
  await rig.idle();

  assert.equal(rig.input(operationId)?.status, 'cancelled');
  assert.equal(rig.inputs.compaction(rig.conversationId), undefined);
  assert.deepEqual([rig.asked(), rig.summary()], [1, undefined]);
  assert.ok(rig.transcript.usage().input > 20_000, 'the request is counted');
});

const Sent = z.looseObject({
  max_tokens: z.number(),
  system: z.unknown(),
  tools: z.unknown().optional(),
  messages: z.array(z.looseObject({ role: z.string(), content: z.unknown() })),
});

/** What a request says, without the marks of what to cache, which move on and make a block of a text. */
const plain = (sent: unknown): unknown =>
  JSON.parse(
    JSON.stringify(sent, (key, value: unknown) => {
      if (key === 'cache_control') return undefined;

      return key === 'content' && typeof value === 'string' ? [{ type: 'text', text: value }] : value;
    }),
  );

const CLAUDE = { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' } as const;
const GPT = { provider: 'openai', id: 'gpt-6.3-astra', effort: 'high' } as const;

/** A chat that the provider has in its cache, and what it is sent. The summary is asked for by hand. */
async function cachedChat({ model = CLAUDE, answers }: { model?: RunModel; answers: Said[] }) {
  const world = providers({ text: 'First' }, { text: 'Second' }, ...answers);
  answerFetch(world.outbound);
  const models = sessionModels({ modelKey: () => 'key' }, () => Promise.reject(new Error('It has no attachments')));
  const build = defineTool({
    name: 'build',
    description: 'Builds it',
    parameters: z.object({}),
    execute: async () => ({ output: 'built' }),
  });

  const rig = await runnerRig([build], { models });
  rig.transcript.setModel(rig.conversationId, model);

  for (const text of ['old', 'new']) {
    rig.send(`${text} ${'words '.repeat(15_000)}`);
    await rig.idle();
  }

  return {
    ...rig,
    compact: async () => {
      rig.inputs.startCompaction(rig.conversationId, 'manual');
      rig.wake();
      await rig.idle();
      const newest = rig.transcript.newest(rig.conversationId, 'compaction');

      return newest?.kind === 'compaction' ? newest.compaction.summary : undefined;
    },
    refused: world.refused,
    /** Whether the last request told the chat as text. */
    isToldAsText: () => world.asked.at(-1)?.body.includes('<conversation>') ?? false,
    sent: () => world.asked.map(({ body }) => Sent.parse(plain(JSON.parse(body)))),
    async [Symbol.asyncDispose]() {
      await rig[Symbol.asyncDispose]();
      globalThis.fetch = realFetch;
    },
  };
}

test('a summary is asked for over the chat as the provider has it in its cache, with low effort', async () => {
  const text = '## Goal\nShip it\n\n## Next Steps\n1. Test it';
  await using rig = await cachedChat({ answers: [{ text }] });
  assert.equal(await rig.compact(), text);

  const [, last, summary] = rig.sent();
  assert.ok(last && summary);
  assert.deepEqual([summary.system, summary.tools], [last.system, last.tools]);
  assert.deepEqual(summary.messages.slice(0, last.messages.length), last.messages);
  const added = JSON.stringify(summary.messages.slice(last.messages.length));
  assert.match(added, /do NOT call a tool/);
  assert.match(added, /"effort":"low"/);
});

test('a request that the provider refused changes nothing about what it has in its cache', async () => {
  const text = '## Goal\nShip it\n\n## Next Steps\n1. Test it';
  await using rig = await cachedChat({ answers: [{ status: 401 }, { text }] });
  rig.send('Refused');
  await rig.idle();
  assert.equal(await rig.compact(), text);
  assert.match(JSON.stringify(rig.sent().at(-1)), /Refused.*do NOT call a tool/);
});

test('without that cache, the chat is told as text', async () => {
  await using late = await cachedChat({ answers: [{ text: 'Late' }] });
  await late.pass(6 * 60_000);
  assert.equal(await late.compact(), 'Late');
  assert.ok(late.isToldAsText());
  await late[Symbol.asyncDispose]();

  // OpenAI keeps it for half an hour.
  for (const [minutes, isText] of [
    [20, false],
    [31, true],
  ] as const) {
    await using gpt = await cachedChat({
      model: GPT,
      answers: [{ text: '## Goal\nShip it\n\n## Next Steps\nTest it' }],
    });
    await gpt.pass(minutes * 60_000);
    assert.ok(await gpt.compact());
    assert.equal(gpt.isToldAsText(), isText, `after ${minutes} minutes`);
  }

  await using changed = await cachedChat({ answers: [{ text: 'Changed' }] });
  changed.store.db.sql.run('DELETE FROM entries WHERE id = (SELECT min(id) FROM entries)');
  await changed.compact();
  assert.ok(changed.isToldAsText(), 'the chat begins another way');
  await changed[Symbol.asyncDispose]();

  await using full = await cachedChat({ answers: [{ text: 'Full' }] });
  const user = { text: 'words '.repeat(450_000), attachments: [], steered: false };
  full.transcript.append(full.conversationId, { kind: 'user', user });
  assert.equal(await full.compact(), 'Full');
  assert.deepEqual(full.refused, ['anthropic: prompt is too long']);
  assert.ok(full.isToldAsText(), 'the chat has no room for the request');
  await full[Symbol.asyncDispose]();

  await using busy = await cachedChat({ answers: [{ calls: [call('build', {})] }, { text: 'Told' }] });
  assert.equal(await busy.compact(), 'Told');
  assert.ok(busy.isToldAsText(), 'the model went on with the work');
  assert.equal(busy.sent().length, 4);
  await busy[Symbol.asyncDispose]();

  await using wordy = await cachedChat({ answers: [{ text: 'I will fix the login page now.' }, { text: 'Told' }] });
  assert.equal(await wordy.compact(), 'Told');
  assert.ok(wordy.isToldAsText(), 'the model went on in words');
});

test('a summary reads a long argument of a call in part, as it does a result', () => {
  const message = says('', call('write', { path: 'a.js', content: 'x'.repeat(20_000) }));
  const { messages } = summaryRequest([{ id: 1, createdAt: '', kind: 'assistant', message }], null, 100_000);
  const text = JSON.stringify(messages);
  assert.match(text, /a\.js.*more characters truncated/);
  assert.ok(text.length < 6000);
});

const tooLong = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'prompt is too long' });

/** What the person said long ago, of about `chars` characters. */
const old = (chars: number) => ({
  kind: 'user' as const,
  user: { text: 'words '.repeat(chars / 6), attachments: [], steered: false },
});

test('results that the model has not read yet stay whole, also when a message came in beside them', async () => {
  const big = defineTool({
    name: 'big',
    description: 'Returns much',
    parameters: z.object({ name: z.string() }),
    execute: ({ name }) => {
      if (name === 'one') rig.steer('And look at this');

      return { output: `${name} ${'x'.repeat(48_000)} end of ${name}` };
    },
  });

  await using rig = await runnerRig([big]);
  rig.transcript.append(rig.conversationId, old(600_000));
  let asked = '';
  rig.answer(
    says('Reading', ...['one', 'two', 'three'].map((name) => call('big', { name }))),
    says('What was said'),
    (context) => {
      asked = JSON.stringify(context.messages);

      return says('Done');
    },
  );
  rig.send();
  await rig.idle();

  assert.equal(rig.asked(), 3);
  assert.match(asked, /What was said.*end of one.*end of two.*end of three.*And look at this/);
});

test('a message after a summary that did not help enough gets another', async () => {
  await using rig = await runnerRig();
  const { transcript, conversationId } = rig;
  transcript.append(conversationId, old(600));
  const asked = says('Looking', call('look', {}));
  const answer = transcript.append(conversationId, { kind: 'assistant', message: asked });
  transcript.append(conversationId, {
    kind: 'tool_result',
    call: { entryId: answer.id, callId: asked.content.find((block) => block.type === 'toolCall')?.id ?? '' },
    result: {
      toolName: 'look',
      content: [{ type: 'text', text: 'x'.repeat(90_000) }],
      isError: false,
      diagnostics: [],
    },
  });

  rig.answer(tooLong(), says('First summary'), tooLong(), tooLong(), says('Second summary'), says('Done'));
  const first = rig.send('Go');
  await rig.idle();
  const second = rig.send('Go on');
  await rig.idle();
  assert.deepEqual(
    [first, second].map(({ operationId }) => rig.input(operationId)?.status),
    ['failed', 'done'],
  );
  assert.equal(rig.asked(), 6);
});

test('a summary waits for the calls that a restart cut off, whose results it would lose', async () => {
  const started: (() => void)[] = [];
  const wait = defineTool({
    name: 'wait',
    description: 'Waits',
    replay: 'safe',
    parameters: z.object({}),
    execute: (_args, { signal }) =>
      new Promise((resolve, reject) => {
        started.push(() => resolve({ output: 'It ended' }));
        signal.addEventListener('abort', () => reject(new Error('Stopped')));
      }),
  });

  await using rig = await runnerRig([wait]);
  for (let said = 0; said < 2; said++) rig.transcript.append(rig.conversationId, old(90_000));
  let last = '';
  rig.answer(says('Waiting', call('wait', {})), says('What was said'), (context) => {
    last = JSON.stringify(context.messages);

    return says('Done');
  });
  rig.send();
  await waitFor(() => started.length === 1, Boolean);
  rig.inputs.startCompaction(rig.conversationId, 'manual');
  await rig.restart();
  await waitFor(() => started.length === 2, Boolean);
  assert.equal(rig.asked(), 1);
  started[1]?.();
  await rig.idle();
  assert.match(last, /What was said.*It ended/);
});

test('a summary that fails and the run that needs it end in one write', async () => {
  await using rig = await longChat();
  rig.store.db.sql.run(
    "CREATE TRIGGER crash BEFORE UPDATE ON inputs WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'crash'); END",
  );
  rig.answer(tooLong(), refuses('billing'), says('What was said'), says('Done'));
  const { operationId } = rig.send();
  await rig.idle();
  assert.deepEqual(
    [rig.input(operationId)?.status, rig.inputs.compaction(rig.conversationId)?.reason],
    ['running', 'overflow'],
  );

  // So the next start goes on with the summary, and doesn't send the request that was too long again.
  rig.store.db.sql.run('DROP TRIGGER crash');
  await rig.restart();
  await rig.idle();
  assert.deepEqual([rig.input(operationId)?.status, rig.asked()], ['done', 4]);
});

test('an earlier summary is never cut to make the next one fit', () => {
  const summary = `${'words '.repeat(1000)}the last next step`;
  const said = { summary, firstKept: 1, reason: 'manual' } as const;
  const { usage } = says('');
  const entries = [
    { id: 1, createdAt: '', kind: 'compaction' as const, compaction: said, usage },
    { id: 2, createdAt: '', ...old(60_000) },
  ];
  const request = JSON.stringify(summaryRequest(entries, null, 2200).messages);
  assert.match(request, /the last next step.*more characters truncated/);
  assert.ok(request.length < 20_000);
});
