import assert from 'node:assert/strict';
import test from 'node:test';

import { type Entry, HistoryResponse, type SentMessage } from '@cloud-swe/protocol';

import { holdModel } from '../support/held-rig.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { call, model, userMessage } from '../support/rig.ts';

const sentOf = (entries: readonly Entry[], text: string): SentMessage | undefined => userMessage(entries, text).sent;

test('a steer taken after a tool round is marked steered on snapshot, restart and pagination, while a late steer starts a new turn', async () => {
  await using rig = await lifecycleRig();
  const held = holdModel(rig);

  const send = async (sessionId: string, text: string, mode: 'reject' | 'steer' = 'reject') =>
    rig.accepted(await rig.submit(sessionId, { text, mode }));

  try {
    const session = await rig.create();
    const first = await send(session.id, 'Tidy the tests');
    await held.call(0);
    const steer = await send(session.id, 'Use pnpm, not npm', 'steer');

    (await held.call(0)).finish(modelAnswer(model.id, [call('tool_search', { query: 'tests' })]));
    const next = await held.call(1);
    assert.match(next.body, /Use pnpm, not npm/, 'the run went on with the steer');

    const during = (await rig.snapshot(session.id)).history.entries;
    assert.deepEqual(sentOf(during, 'Tidy the tests'), { operationId: first.operationId, steered: false });
    assert.deepEqual(sentOf(during, 'Use pnpm'), { operationId: steer.operationId, steered: true });

    const late = await send(session.id, 'Too late to steer', 'steer');

    // Final answer before reading `late`, so `late` starts its own turn with steered: false.
    next.finish();
    const third = await held.call(2);
    assert.match(third.body, /Too late to steer/);
    third.finish();
    await rig.settled(session.id);

    await rig.restart();
    const entries = (await rig.history(session.id)).entries;
    assert.deepEqual(sentOf(entries, 'Tidy the tests'), { operationId: first.operationId, steered: false });
    assert.deepEqual(sentOf(entries, 'Use pnpm'), { operationId: steer.operationId, steered: true });
    assert.deepEqual(sentOf(entries, 'Too late to steer'), { operationId: late.operationId, steered: false });

    // Also on a page that starts at the steer.
    const index = entries.indexOf(userMessage(entries, 'Use pnpm'));
    const page = await rig.api(`${rig.conversation(session.id)}/history?limit=${entries.length - index}`);
    const paged = HistoryResponse.parse(await page.json());
    assert.equal(paged.entries[0]?.id, entries[index]?.id);
    assert.deepEqual(sentOf(paged.entries, 'Use pnpm'), { operationId: steer.operationId, steered: true });
  } finally {
    held.release();
  }
});
