/**
 * Path: server/test/sse-disconnect.test.ts
 * Used by: bun run test.
 * Purpose: A client that drops its event stream, idle or while a run streams, makes the Worker print nothing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { lifecycleRig } from './lifecycle-rig.ts';
import { streamedAnswer } from './model-answer.ts';
import { model, printed, runEnded } from './rig.ts';
import { PRINT_CONTROL } from './runtime.ts';

test(
  'a client dropping its event stream, idle or mid-run, makes the Worker print nothing',
  { timeout: 90_000 },
  async () => {
    const rig = await lifecycleRig({ SSE_HEARTBEAT_MS: '800' });

    try {
      const session = await rig.create();
      const chunks = Array.from({ length: 12 }, (_, index) => `part-${index};`);
      rig.setAnswer(() => streamedAnswer(model.id, chunks, 80));

      const output = await printed(async () => {
        const control = await fetch(new URL(`/test/sessions/${session.id}/print`, rig.base()));
        assert.equal(control.status, 204);

        const idle = await rig.events(session.id);
        assert.equal((await idle.read()).event.kind, 'snapshot');
        await idle.close();

        const busy = await rig.events(session.id);
        await busy.read();
        await rig.accepted(await rig.send(session.id, 'Write for a while'));
        await busy.until((snapshot) => snapshot.live.message !== null);
        await busy.close();
        assert.equal(runEnded(await rig.session(session.id)), false, 'the client left while the run was streaming');
        await rig.settled(session.id);

        // Past one heartbeat (800 ms): a stream still running after its client left would have written by then.
        await setTimeout(1_000);
      });

      assert.ok(output.includes(PRINT_CONTROL), "the Thread's own output is captured");
      assert.equal(output.replace(PRINT_CONTROL, '').trim(), '', 'nothing else is printed');
    } finally {
      await rig.close();
    }
  },
);
