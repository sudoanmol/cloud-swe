/**
 * Path: server/test/tools.test.ts
 * Used by: bun run test.
 * Purpose: Native Pi read, write, edit and parallel bash use the session sandbox, and a read sent beside the command that writes its file says the file is missing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, model, waitFor } from './rig.ts';

test('native Pi read/write/edit and parallel bash calls use the session sandbox', { timeout: 40_000 }, async () => {
  const rig = await lifecycleRig();

  const calls: Call[][] = [
    [{ id: 'write1', name: 'write', arguments: { path: 'src/example.txt', content: 'hello\nworld\n' } }],
    [{ id: 'read1', name: 'read', arguments: { path: 'src/example.txt', offset: 2, limit: 1 } }],
    [
      {
        id: 'edit1',
        name: 'edit',
        arguments: { path: 'src/example.txt', edits: [{ oldText: 'world', newText: 'Pi' }] },
      },
    ],
    [
      { id: 'bash1', name: 'bash', arguments: { command: 'printf first; sleep 0.5; cat src/example.txt' } },
      { id: 'bash2', name: 'bash', arguments: { command: 'printf second; sleep 0.5; printf done' } },
    ],
    [{ id: 'bash3', name: 'bash', arguments: { command: 'printf failing; exit 7' } }],
  ];

  let dispatches = 0;
  // Whether the second bash call was dispatched while the first one's dispatch was still held open.
  let overlapped: boolean | undefined;
  rig.setAnswer(() => modelAnswer(model.id, calls.shift() ?? []));

  rig.setIntercept(async (request) => {
    if (!request.path.endsWith('/commands')) return undefined;
    dispatches++;

    // Hold the first dispatch until the second arrives: calls run one after another would never send it.
    if (dispatches === 1) {
      overlapped = await waitFor(
        async () => dispatches,
        (count) => count >= 2,
        10_000,
      ).then(
        () => true,
        () => false,
      );
    }

    return undefined;
  });

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Exercise the tools'));
    const current = await rig.settled(session.id);

    const { bodies } = rig;
    assert.equal(current.run.kind, 'completed', JSON.stringify(current.run));
    assert.equal(calls.length, 0);
    assert.match(toolResults(bodies[2] ?? '').at(-1)?.output ?? '', /world/);
    assert.match(bodies[4] ?? '', /hello\\nPi/);
    const failed = toolResults(bodies[5] ?? '').at(-1);
    assert.equal(failed?.isError, true);
    assert.match(failed?.output ?? '', /failing/);
    assert.match(failed?.output ?? '', /exited with code 7/);
    assert.equal(dispatches, 3);
    assert.equal(overlapped, true, 'independent calls launch in parallel');

    const history = JSON.stringify(await rig.history(session.id));
    assert.ok(history.includes('write1'));
    assert.ok(history.includes('bash2'));
    assert.ok(bodies.every((body) => body.includes('"name":"read"') && body.includes('"name":"bash"')));
  } finally {
    await rig.close();
  }
});

// What a real chat did on 2026-12-20: one answer held the screenshot command and the read of its file. Calls in one
// answer run together, so the read came first and was told "Sandbox request failed", which reads as a broken sandbox.
test('a read sent with the command that writes its file says the file is not found, and passes in the next answer', async () => {
  const rig = await lifecycleRig();

  const calls: Call[][] = [
    [
      { id: 'late', name: 'bash', arguments: { command: 'sleep 1; printf made > late.txt' } },
      { id: 'early', name: 'read', arguments: { path: 'late.txt' } },
    ],
    [{ id: 'after', name: 'read', arguments: { path: 'late.txt' } }],
  ];

  rig.setAnswer(() => modelAnswer(model.id, calls.shift() ?? []));

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Read a file as it is written'));
    const current = await rig.settled(session.id);

    assert.equal(current.run.kind, 'completed', JSON.stringify(current.run));
    const early = toolResults(rig.bodies[1] ?? '').find((result) => result.callId === 'early');
    assert.equal(early?.isError, true, JSON.stringify(early));
    assert.match(early?.output ?? '', /File not found: .*late\.txt/);
    assert.doesNotMatch(early?.output ?? '', /Sandbox request failed/);
    const after = toolResults(rig.bodies[2] ?? '').find((result) => result.callId === 'after');
    assert.equal(after?.isError, false, JSON.stringify(after));
    assert.match(after?.output ?? '', /made/);
  } finally {
    await rig.close();
  }
});
