/**
 * Path: server/test/event-frames.test.ts
 * Used by: bun run test.
 * Purpose: A burst of Pi publications coalesces into fewer SSE frames, ending on the final state.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig } from './lifecycle-rig.ts';

const writes = 60;

// Within a frame the server writes a committed entries event, then the live layer, then the session (`step` in
// events.ts), so an event that does not come later in that order starts a new frame.
const FRAME_ORDER: readonly string[] = ['entries', 'live', 'session'];

/** How many frames a run of events arrived in, counted by the fixed order of events inside a frame. */
const frameCount = (kinds: readonly string[]) =>
  kinds.filter((kind, index) => index === 0 || FRAME_ORDER.indexOf(kind) <= FRAME_ORDER.indexOf(kinds[index - 1] ?? ''))
    .length;

test('a burst of publications is coalesced into fewer frames and the last frame has the final state', async () => {
  // A heartbeat carries whatever the server has not sent, so at the production 15 s a slow run's heartbeat would hide a
  // forgotten last push. At this interval only the first frame is one.
  const rig = await lifecycleRig({ SSE_HEARTBEAT_MS: '60000' });

  try {
    const session = await rig.create();
    const stream = await rig.events(session.id);
    await stream.next();

    const code = `for (let i = 0; i < ${writes}; i++) await tools.write({path: 'f' + i + '.txt', content: 'x'}); return 'done';`;
    await rig.accepted(
      await rig.send(session.id, 'burst', undefined, { id: 'burst', name: 'codemode', arguments: { code } }),
    );

    const from = stream.received.length;

    // Sixty sandbox writes take longer the busier the machine is, so the stream's bound for a missing push starts only
    // once the server says the run has ended.
    const last = await stream.untilReached(
      (state) =>
        state.session.run.kind === 'completed' &&
        state.history.entries.some((entry) => entry.kind === 'tool' && entry.name === 'codemode'),
      rig.settled(session.id),
    );

    const frames = frameCount(stream.received.slice(from).map(({ event }) => event.kind));
    const codemode = last.history.entries.find((entry) => entry.kind === 'tool' && entry.name === 'codemode');
    assert.equal(codemode?.kind === 'tool' ? codemode.nestedCalls.length : 0, writes);
    // Every nested write commits at least once, so publications >= writes.
    assert.ok(frames < writes, `${frames} frames for at least ${writes} publications`);
    await stream.close();
  } finally {
    await rig.close();
  }
});
