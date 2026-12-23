import assert from 'node:assert/strict';
import test from 'node:test';

import { HISTORY_PAGE_LIMIT, HistoryResponse } from '@cloud-swe/protocol';

import type { sessionEvents } from '../support/event-stream.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model } from '../support/rig.ts';

test('native history pagination, tool arguments, stable IDs and snapshot SSE survive reconnect and restart', async () => {
  await using rig = await lifecycleRig();
  const answer = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let turn = 0;

  rig.setAnswer(async () => {
    turn++;

    if (turn === 1) {
      started.resolve();
      await answer.promise;

      return modelAnswer(model.id, [{ id: 'call-A', name: 'bash', arguments: { command: 'printf hi' } }]);
    }

    return modelAnswer(model.id);
  });

  const streams: Awaited<ReturnType<typeof sessionEvents>>[] = [];

  try {
    const session = await rig.create();
    const get = (query: string, id = session.id) => rig.api(`${rig.conversation(id)}/history${query}`);

    const connect = async () => {
      const stream = await rig.events(session.id);
      streams.push(stream);

      return stream;
    };

    const stream = await connect();
    const initial = await stream.next();
    assert.equal(initial.session.id, session.id);
    assert.deepEqual(initial, await rig.snapshot(session.id));

    await rig.accepted(await rig.send(session.id, 'history input'));
    await stream.until((frame) => frame.session.run.kind === 'running');
    await stream.close();
    const reconnect = await connect();
    assert.equal((await reconnect.next()).session.run.kind, 'running', 'disconnect does not cancel the accepted input');
    await started.promise;
    answer.resolve();
    const frame = await reconnect.until((snapshot) => snapshot.session.run.kind === 'completed');
    assert.ok(frame.history.entries.some((entry) => entry.kind === 'message' && entry.role === 'assistant'));
    await reconnect.close();
    const full = await rig.history(session.id);
    assert.ok(full.entries.length >= 3);
    assert.equal(
      (await rig.snapshot(session.id)).history.nextCursor,
      null,
      'a snapshot that starts the conversation offers no older page',
    );
    assert.ok(
      full.entries.every((entry) => /^[1-9][0-9]*$/.test(entry.id)),
      'Pi IDs are plain session-scoped strings',
    );
    const ids: string[] = [];
    const tools: unknown[] = [];
    let cursor: string | null = null;

    do {
      const response = await get('?limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      assert.equal(response.status, 200);
      const page = HistoryResponse.parse(await response.json());
      ids.push(...page.entries.map(({ id }) => id));

      for (const entry of page.entries) if (entry.kind === 'tool') tools.push(entry.arguments);
      cursor = page.nextCursor;
    } while (cursor);

    assert.deepEqual(ids, full.entries.map(({ id }) => id).reverse());
    assert.deepEqual(tools, [{ command: 'printf hi' }], 'tool arguments survive when the call is on an older page');
    assert.equal((await get('?cursor=e30=')).status, 400);
    assert.equal((await get('?limit=0')).status, 400);
    const other = await rig.create();
    const firstPage = HistoryResponse.parse(await (await get('?limit=1')).json());
    assert.ok(firstPage.nextCursor);
    const foreign = await get('?cursor=' + encodeURIComponent(firstPage.nextCursor), other.id);
    assert.equal(foreign.status, 400);
    await rig.restart();
    assert.deepEqual(await rig.history(session.id), full);
    const restarted = await connect();
    assert.equal((await restarted.next()).session.run.kind, 'completed');
    await restarted.close();
  } finally {
    answer.resolve();

    for (const stream of streams) await stream.close().catch(() => {});
  }
});

test('a snapshot offers older pages once the conversation is longer than one', async () => {
  await using rig = await lifecycleRig();
  rig.setAnswer(() => modelAnswer(model.id));
  const session = await rig.create();
  let snapshot = await rig.snapshot(session.id);

  while (snapshot.history.nextCursor === null) {
    assert.ok(snapshot.history.entries.length <= HISTORY_PAGE_LIMIT);
    await rig.run(session.id, 'again');
    snapshot = await rig.snapshot(session.id);
  }

  assert.equal(snapshot.history.entries.length, HISTORY_PAGE_LIMIT);
  const cursor = encodeURIComponent(snapshot.history.nextCursor);
  const response = await rig.api(`${rig.conversation(session.id)}/history?cursor=${cursor}`);
  const older = HistoryResponse.parse(await response.json());
  assert.ok(older.entries.length > 0, 'the page it offers is not empty');
  assert.equal(older.nextCursor, null);
});
