import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import { summaryRequest } from '../../src/harness/compactor.ts';
import { worthCompacting } from '../../src/harness/context.ts';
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

/** A chat on Claude that the provider has in its cache, and what it is sent. The summary is asked for by hand. */
async function cachedChat({ effort = 'high', answers }: { effort?: 'high' | 'low'; answers: Said[] }) {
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
  rig.transcript.setModel(rig.conversationId, { provider: 'anthropic', id: 'claude-sonnet-5-6', effort });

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

test('without that cache, the chat is told as text', async () => {
  const isToldAsText = (rig: Awaited<ReturnType<typeof cachedChat>>) =>
    rig
      .sent()
      .at(-1)
      ?.messages.some(({ content }) => JSON.stringify(content).includes('<conversation>'));

  await using late = await cachedChat({ answers: [{ text: 'Late' }] });
  await late.pass(6 * 60_000);
  assert.equal(await late.compact(), 'Late');
  assert.ok(isToldAsText(late));
  await late[Symbol.asyncDispose]();

  await using changed = await cachedChat({ answers: [{ text: 'Changed' }] });
  changed.store.db.sql.run('DELETE FROM entries WHERE id = (SELECT min(id) FROM entries)');
  await changed.compact();
  assert.ok(isToldAsText(changed), 'the chat begins another way');
  await changed[Symbol.asyncDispose]();

  await using full = await cachedChat({ answers: [{ text: 'Full' }] });
  const user = { text: 'words '.repeat(450_000), attachments: [], steered: false };
  full.transcript.append(full.conversationId, { kind: 'user', user });
  assert.equal(await full.compact(), 'Full');
  assert.deepEqual(full.refused, ['anthropic: prompt is too long']);
  assert.ok(isToldAsText(full), 'the chat has no room for the request');
  await full[Symbol.asyncDispose]();

  await using busy = await cachedChat({ answers: [{ calls: [call('build', {})] }, { text: 'Told' }] });
  assert.equal(await busy.compact(), 'Told');
  assert.ok(isToldAsText(busy), 'the model went on with the work');
  assert.equal(busy.sent().length, 4);
  await busy[Symbol.asyncDispose]();

  await using wordy = await cachedChat({ answers: [{ text: 'I will fix the login page now.' }, { text: 'Told' }] });
  assert.equal(await wordy.compact(), 'Told');
  assert.ok(isToldAsText(wordy), 'the model went on in words');
});

test('a summary reads a long argument of a call in part, as it does a result', () => {
  const message = says('', call('write', { path: 'a.js', content: 'x'.repeat(20_000) }));
  const { messages } = summaryRequest([{ id: 1, createdAt: '', kind: 'assistant', message }], null, 100_000);
  const text = JSON.stringify(messages);
  assert.match(text, /a\.js.*more characters truncated/);
  assert.ok(text.length < 6000);
});
