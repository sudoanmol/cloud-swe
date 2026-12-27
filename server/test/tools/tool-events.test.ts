import assert from 'node:assert/strict';
import test from 'node:test';

import type { Snapshot } from '@cloud-swe/protocol';

import type { sessionEvents } from '../support/event-stream.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import type { Call } from '../support/rig.ts';

const liveCall = ({ live }: Snapshot, id: string) => live.tools.find(({ toolCallId }) => toolCallId === id);

/** Whether the call runs and has shown `output` so far. */
const shows = (frame: Snapshot, id: string, output: string) => {
  const outcome = liveCall(frame, id)?.outcome;

  return outcome?.kind === 'running' && outcome.output?.includes(output) === true;
};

const saved = ({ history }: Pick<Snapshot, 'history'>, id: string) =>
  history.entries.find((entry) => entry.kind === 'tool' && entry.toolCallId === id);

test('calls made side by side show their arguments and output as they run, end one by one, and are kept', async () => {
  // A 1 s stop limit, so the cancel below shows within its 3 s wait even if the kill path waits on the limit.
  await using rig = await lifecycleRig({ COMMAND_STOP_MS: '1000' });
  const streams: Array<Awaited<ReturnType<typeof sessionEvents>>> = [];

  try {
    const session = await rig.create();

    const connect = async () => {
      const stream = await rig.events(session.id);
      streams.push(stream);

      return stream;
    };

    const send = async (...calls: Call[]) =>
      rig.accepted(await rig.send(session.id, 'Exercise tool events', undefined, calls));

    const initial = await connect();
    assert.deepEqual((await initial.next()).live.tools, []);

    await send(
      { id: 'write', name: 'write', arguments: { path: 'event.txt', content: 'event-content' } },
      { id: 'left', name: 'bash', arguments: { command: 'printf left-start; sleep 2; printf left-end' } },
      { id: 'right', name: 'bash', arguments: { command: 'printf right-start; sleep 2; printf right-end' } },
    );

    // Both commands run at the same time, and the write is saved before they are done.
    const running = await initial.until(
      (frame) =>
        shows(frame, 'left', 'left-start') &&
        shows(frame, 'right', 'right-start') &&
        saved(frame, 'write') !== undefined,
    );

    assert.equal(liveCall(running, 'write'), undefined);
    assert.equal(liveCall(running, 'left')?.arguments?.command, 'printf left-start; sleep 2; printf left-end');
    await initial.close();

    const reconnect = await connect();
    const replacement = await reconnect.next();
    assert.equal(replacement.session.run.kind, 'running');
    assert.ok(liveCall(replacement, 'left'));

    const finished = await reconnect.until(({ session }) => session.run.kind === 'completed');
    assert.deepEqual(finished.live.tools, []);

    for (const [id, output] of [
      ['left', 'left-startleft-end'],
      ['right', 'right-startright-end'],
    ] as const) {
      const entry = saved(finished, id);
      assert.ok(entry?.kind === 'tool' && entry.outcome.kind === 'succeeded', id);
      assert.equal(entry.outcome.output, output);
      assert.match(entry.id, /^[0-9]+$/);
    }

    assert.ok(
      finished.history.entries.some(
        (entry) =>
          entry.kind === 'message' &&
          entry.content.some((block) => block.kind === 'tool_call' && block.toolCallId === 'left'),
      ),
    );
    await reconnect.close();

    const cancelStream = await connect();
    await cancelStream.next();

    const active = await send({
      id: 'cancel-tool',
      name: 'bash',
      arguments: { command: 'printf cancel-start; sleep 10; printf must-not-run' },
    });

    await cancelStream.until((frame) => shows(frame, 'cancel-tool', 'cancel-start'));
    await rig.cancelled(await rig.cancel(session.id, active.runId));

    await cancelStream.until((frame) => {
      const entry = saved(frame, 'cancel-tool');

      return frame.session.run.kind === 'cancelled' && entry?.kind === 'tool' && entry.outcome.kind === 'interrupted';
    }, 3_000);

    await cancelStream.close();
    const before = await rig.history(session.id);
    await rig.restart();
    assert.deepEqual(await rig.history(session.id), before);
    const snapshot = await rig.snapshot(session.id);
    assert.equal(snapshot.session.run.kind, 'cancelled');
    assert.equal(snapshot.live.toolsTruncated, false);
  } finally {
    for (const stream of streams) await stream.close().catch(() => {});
  }
});
