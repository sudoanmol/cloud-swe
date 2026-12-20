/**
 * Path: server/test/native-content.test.ts
 * Used by: bun run test.
 * Purpose: Pi content the server doesn't recognise never fails a view.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { threadDatabases, waitFor } from './rig.ts';

type Message = { role: string; content: unknown; timestamp: unknown };

/** Rewrites each Pi entry's one message through `change`, as a stopped Worker's SQLite files allow. */
async function rewriteEntries(storage: string, change: (message: Message) => void) {
  for (const path of await threadDatabases(storage)) {
    const database = new DatabaseSync(path);

    try {
      const table = database
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%entries'`)
        .get();

      if (!table) continue;
      const name = String(table.name);
      const update = database.prepare(`UPDATE "${name}" SET record = ? WHERE id = ?`);

      for (const row of database.prepare(`SELECT id, record FROM "${name}"`).all()) {
        const record = JSON.parse(String(row.record));
        const [message] = record.model ?? [];

        if (!message) continue;
        change(message);
        update.run(JSON.stringify(record), Number(row.id));
      }
    } finally {
      database.close();
    }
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

      await rig.restart(() =>
        rewriteEntries(rig.storage, (message) => {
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
