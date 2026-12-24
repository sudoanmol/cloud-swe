import assert from 'node:assert/strict';
import test from 'node:test';

import { worthCompacting } from '../../src/harness/context.ts';
import { waitFor } from '../support/rig.ts';
import { refuses, runnerRig, says, saysCut } from '../support/runner-rig.ts';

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
