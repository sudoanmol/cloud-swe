/**
 * Path: server/test/native-content.test.ts
 * Used by: bun run test.
 * Purpose: Pi content the server doesn't recognise never fails a view.
 */

import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { piFile } from '../src/sessions/host.ts';
import { forgetMessages } from '../src/sessions/search.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { waitFor } from './rig.ts';

type Message = { role: string; content: unknown; timestamp: unknown };

type Row = { id: number; record: string };

/** Rewrites each of the session's Pi entries that holds one message through `change`, while no server has the file open. */
function rewriteEntries(path: string, change: (message: Message) => void) {
  const database = new Database(path);

  try {
    const [table] = database
      .query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%entries'`)
      .all();

    assert.ok(table);
    const update = database.query(`UPDATE "${table.name}" SET record = ? WHERE id = ?`);

    for (const { id, record } of database.query<Row, []>(`SELECT id, record FROM "${table.name}"`).all()) {
      const entry = JSON.parse(record);
      const [message] = entry.model ?? [];

      if (!message) continue;
      change(message);
      update.run(JSON.stringify(entry), id);
    }
  } finally {
    database.close();
  }
}

test(
  'null, numeric, type-less and unknown blocks, bad timestamps and unknown roles never fail a view',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'hello', undefined, rig.bash('printf hi')));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');

      let assistants = 0;

      // The restarted server copies the messages for the list again, from the rewritten entries.
      forgetMessages(rig.store(session.id), 1);

      await rig.restart(async () =>
        rewriteEntries(piFile(rig.dataDir, session.id), (message) => {
          if (message.role === 'user') {
            message.content = [
              null,
              42,
              'loose',
              { text: 'no type' },
              { type: 'mystery' },
              { type: 'text', text: 'kept' },
            ];
          } else if (message.role === 'toolResult') {
            message.content = 7;
          } else if (message.role === 'assistant' && assistants++ === 0) {
            // The call's message: a bad timestamp, and new text for the list row's preview.
            message.timestamp = 'not-a-time';
            message.content = [
              { type: 'text', text: 'older answer' },
              ...(Array.isArray(message.content) ? message.content.slice(1) : []),
            ];
          } else if (message.role === 'assistant') {
            message.role = 'mystery';
          }
        }),
      );

      assert.equal(assistants, 2);
      const sessionResponse = await rig.api(`/v1/sessions/${session.id}`);
      assert.equal(sessionResponse.status, 200, await sessionResponse.clone().text());

      const history = await rig.history(session.id);
      const byKind = (kind: string) => history.entries.filter((entry) => entry.kind === kind);
      const user = history.entries.find((entry) => entry.kind === 'message' && entry.role === 'user');
      assert.deepEqual(user?.kind === 'message' && user.content, [{ kind: 'text', text: 'kept' }]);
      assert.equal(byKind('tool').length, 1, 'a tool result with unknown content is still a tool entry');
      assert.ok(byKind('native').length >= 2, 'the bad timestamp and the unknown role are native entries');
      assert.ok(history.entries.every((entry) => entry.native !== undefined));

      const snapshot = await rig.snapshot(session.id);
      assert.deepEqual(
        snapshot.history.entries.map(({ id, kind }) => [id, kind]),
        history.entries.slice(-snapshot.history.entries.length).map(({ id, kind }) => [id, kind]),
      );

      const stream = await rig.events(session.id);
      assert.equal((await stream.next()).session.id, session.id);
      await stream.close();

      const row = await waitFor(
        async () => ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions[0],
        (summary) => summary?.preview === 'older answer',
      );

      assert.ok(row && Number.isFinite(Date.parse(row.updatedAt)));
    } finally {
      await rig.close();
    }
  },
);
