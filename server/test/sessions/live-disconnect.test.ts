import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { streamedAnswer } from '../support/model-answer.ts';
import { model, printed, runEnded } from '../support/rig.ts';

test('a client that goes away, idle or mid-run, is nothing the server logs', async () => {
  await using rig = await lifecycleRig({ LIVE_CHECK_MS: '800' });

  const session = await rig.create();
  const chunks = Array.from({ length: 12 }, (_, index) => `part-${index};`);
  const hold = Promise.withResolvers<void>();
  rig.setAnswer(() => streamedAnswer(model.id, chunks, 80, hold.promise));

  try {
    const output = await printed(async () => {
      const idle = await rig.events(session.id);
      assert.equal((await idle.read()).event.kind, 'snapshot');
      idle.close();

      const busy = await rig.events(session.id);
      await busy.read();
      await rig.accepted(await rig.send(session.id, 'Write for a while'));
      await busy.until((snapshot) => snapshot.live.message !== null);
      busy.close();
      assert.equal(runEnded(await rig.session(session.id)), false, 'the client left while the run was streaming');
      hold.resolve();
      await rig.settled(session.id);

      // oxlint-disable-next-line tests/no-real-time-wait -- quiet period past 800ms LIVE_CHECK_MS confirming disconnected client logs nothing
      await setTimeout(1_000);
    });

    assert.deepEqual(output.match(/"event":"[^"]+"/g), ['"event":"Run started"', '"event":"Run ended"']);
  } finally {
    hold.resolve();
  }
});
