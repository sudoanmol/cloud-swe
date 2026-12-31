import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { call, model, printed, waitFor } from '../support/rig.ts';

test('a topic that fails ends, logs the kind of error without its text, and following it again goes on', async () => {
  await using rig = await lifecycleRig({ LIVE_CHECK_MS: '200' });

  const { id } = await rig.create();
  const { sql } = rig.services().db;
  const stream = await rig.events(id);
  await stream.next();

  const output = await printed(async () => {
    sql.exec('ALTER TABLE follow_ups RENAME TO misplaced');
    await assert.rejects(
      stream.until(() => false),
      /"ended","id":1,"code":"internal_error"/,
    );
  }, /Live topic failed/);

  assert.match(output, /"event":"Live topic failed","error":"SQLiteError"/);
  assert.doesNotMatch(output, /follow_ups/);

  sql.exec('ALTER TABLE misplaced RENAME TO follow_ups');
  const again = await rig.events(id);
  await rig.accepted(await rig.send(id, 'Hello'));
  await again.until(({ session }) => session.run.kind === 'completed');
  again.close();
});

test('a snapshot shows at most 100 tool calls in progress, and says when there are more', async () => {
  await using rig = await lifecycleRig();
  let release = () => {};

  try {
    const { id } = await rig.create();

    for (const [asked, shown, truncated] of [
      [100, 100, false],
      [101, 100, true],
    ] as const) {
      const gate = new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      });

      rig.setIntercept(({ search }) => (search.includes('held') ? gate : undefined));
      const calls = Array.from({ length: asked }, () => call('read', { path: 'held' }));
      await rig.accepted(await rig.send(id, 'Read', undefined, calls));

      const { live } = await waitFor(
        () => rig.snapshot(id),
        ({ live }) => live.tools.length > 0,
      );

      assert.deepEqual([live.tools.length, live.toolsTruncated], [shown, truncated]);
      release();
      await rig.settled(id);
    }
  } finally {
    release();
  }
});

test('a run that ends for a fault of the server says so, in our words', async () => {
  await using rig = await lifecycleRig();

  const { id } = await rig.create();
  const { sql } = rig.services().db;

  await rig.run(id, 'Hello');

  /** Sends a message whose first answer calls a tool, and changes the database before the second request. */
  const failing = async (change: string) => {
    rig.setAnswer(() => {
      sql.exec(change);

      return modelAnswer(model.id, [call('tool_search', { query: 'tests' })]);
    });

    const { runId } = await rig.accepted(await rig.send(id, 'Go on'));
    const { run } = await rig.settled(id);
    assert.ok(run.kind === 'failed' && run.runId === runId, JSON.stringify(run));

    return [run.code, run.message];
  };

  assert.deepEqual(await failing("UPDATE conversations SET model_id = 'gone'"), [
    'internal',
    'The configured model is not available',
  ]);

  sql.query('UPDATE conversations SET model_id = ?').run(model.id);

  // An entry that can't be read any more fails the run instead of being tried for ever.
  const output = await printed(async () => {
    assert.deepEqual(await failing("UPDATE entries SET content_json = '{}' WHERE id = (SELECT min(id) FROM entries)"), [
      'internal',
      'The run ended because of an internal fault',
    ]);
  });

  assert.match(output, /A run failed/);
  assert.equal(rig.store(id).isAwake(), false, 'and keeps no sandbox awake');
});
