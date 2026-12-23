import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { call, printed } from '../support/rig.ts';

test('a stream that fails ends, logs the kind of error without its text, and a new one goes on', async () => {
  await using rig = await lifecycleRig({ SSE_HEARTBEAT_MS: '200' });

  const { id } = await rig.create();
  const { sql } = rig.services().db;
  const stream = await rig.events(id);
  await stream.next();

  const output = await printed(async () => {
    sql.exec('ALTER TABLE follow_ups RENAME TO misplaced');
    await assert.rejects(
      stream.until(() => false),
      /SSE closed/,
    );
  }, /Session event stream failed/);

  assert.match(output, /"message":"Session event stream failed","error":"SQLiteError"/);
  assert.doesNotMatch(output, /follow_ups/);

  sql.exec('ALTER TABLE misplaced RENAME TO follow_ups');
  const again = await rig.events(id);
  await rig.accepted(await rig.send(id, 'Hello'));
  await again.until(({ session }) => session.run.kind === 'completed');
  await again.close();
});

test('a snapshot shows at most 100 tool calls in progress, and says when there are more', async () => {
  await using rig = await lifecycleRig();
  let release = () => {};

  const holding = () =>
    new Promise<void>((held) => {
      rig.setIntercept(({ search }) => {
        if (!search.includes('held')) return undefined;
        held();

        return new Promise((resolve) => {
          release = () => resolve(undefined);
        });
      });
    });

  try {
    const { id } = await rig.create();

    // The script's own call counts, so 99 inside it fill the list.
    for (const [inside, shown, truncated] of [
      [99, 100, false],
      [100, 100, true],
    ] as const) {
      const code = `await Promise.all(Array.from({ length: ${inside - 1} }, (_, i) => tools.read({ path: 'f' + i }).catch(() => {}))); await tools.read({ path: 'held' });`;
      const held = holding();
      await rig.accepted(await rig.send(id, 'Read', undefined, call('codemode', { code })));
      await held;
      const { live } = await rig.snapshot(id);
      assert.deepEqual([live.tools.length, live.toolsTruncated], [shown, truncated]);
      release();
      await rig.settled(id);
    }
  } finally {
    release();
  }
});

test('a run the engine ended for reasons of its own says which, in our words', async () => {
  await using rig = await lifecycleRig();

  const { id } = await rig.create();
  const { receipt } = await rig.run(id, 'Hello');

  for (const [reason, message] of [
    ['no_model', 'The configured model is not available'],
    ['stale', 'The message was discarded before it ran'],
    ['failed', 'The run ended because of an internal fault'],
  ] as const) {
    // As Pi stores the end of a message it gave up on.
    await rig.restart(async () => {
      const chat = new DatabaseSync(join(rig.dataDir, 'sessions', `${id}.db`));
      chat
        .prepare(`UPDATE pi_submissions SET status = 'unanswered',
            record = json_set(record, '$.status', 'unanswered', '$.reason', ?)`)
        .run(reason);
      chat.close();
    });

    assert.deepEqual((await rig.session(id)).run, {
      kind: 'failed',
      runId: receipt.runId,
      code: 'internal',
      message,
    });
  }
});
