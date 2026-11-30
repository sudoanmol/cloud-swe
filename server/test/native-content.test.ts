/**
 * Path: server/test/native-content.test.ts
 * Used by: pnpm test.
 * Purpose: Pi content the server doesn't recognise never fails a view, and a tool's images reach the app by index while their base64 never leaves the Thread.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { ApiError, HistoryResponse, ListSessionsResponse, SessionEvent, Snapshot } from '@cloud-swe/protocol';

import { toolImages } from '../src/sessions/tool-images.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { headers, runEnded, threadDatabases, waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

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

/** A conversation's stream read as raw text until `signal` aborts it: what has arrived so far, and the whole once done. */
function rawEvents(rig: Rig, sessionId: string, signal: AbortSignal) {
  let text = '';

  const done = (async () => {
    const response = await fetch(new URL(rig.conversation(sessionId) + '/events', rig.base()), { headers, signal });
    assert.equal(response.status, 200);
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();

    try {
      for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
        text += decoder.decode(chunk.value, { stream: true });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }

    // Each frame still parses as the contract says.
    for (const line of text.split('\n')) if (line.startsWith('data: ')) SessionEvent.parse(JSON.parse(line.slice(6)));

    return text;
  })();

  return { arrived: () => text, done };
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

test('images are indexed in result order, listed only when the app can show them, and lose their base64', () => {
  const shot = (data: string, mimeType: string) => ({ type: 'image', data, mimeType });

  const shown = toolImages({
    content: [{ type: 'text', text: 'see' }, shot('AAAA', 'image/png')],
    details: { calls: [{ result: shot('BBBB', 'image/svg+xml') }] },
    structuredOutput: [shot('CCCC', 'image/gif')],
  });

  assert.deepEqual(
    shown.found.map(({ data }) => data),
    ['AAAA', 'BBBB', 'CCCC'],
  );
  assert.deepEqual(shown.images, [
    { index: 0, mediaType: 'image/png' },
    { index: 2, mediaType: 'image/gif' },
  ]);
  assert.deepEqual(shown.details, { calls: [{ result: { type: 'image', mimeType: 'image/svg+xml' } }] });
  assert.deepEqual(shown.structuredOutput, [{ type: 'image', mimeType: 'image/gif' }]);
  assert.deepEqual(toolImages({}), { details: undefined, structuredOutput: undefined, images: [], found: [] });
});

// A 1x1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// A script that outputs the PNG as an image. It holds the bytes as numbers and encodes them itself, so the base64 is in
// no tool call's arguments: only in the result Pi stores.
const SCRIPT = `const bytes = [${[...Buffer.from(PNG, 'base64')].join(',')}];
const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
let data = '';
for (let i = 0; i < bytes.length; i += 3) {
  const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
  data += abc[(n >> 18) & 63] + abc[(n >> 12) & 63] + (i + 1 < bytes.length ? abc[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? abc[n & 63] : '=');
}
image({ type: 'image', data, mimeType: 'image/png' });
await tools.bash({ command: 'sleep 1' });
return 'done';`;

test(
  "a tool's images are listed and served by index, and their base64 reaches no response or event",
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();
    const stop = new AbortController();
    const payloads: string[] = [];

    const read = async (path: string) => {
      const text = await (await rig.api(path)).text();
      payloads.push(text);

      return text;
    };

    const imagePath = (sessionId: string, toolCallId: string, index: number) =>
      `${rig.conversation(sessionId)}/tool-calls/${encodeURIComponent(toolCallId)}/images/${index}`;

    const missing = async (path: string, code: string) => {
      const response = await rig.api(path);
      assert.equal(response.status, 404, path);
      assert.equal(ApiError.parse(await response.json()).error.code, code);
    };

    try {
      const session = await rig.create();
      const frames = rawEvents(rig, session.id, stop.signal);
      const call = { id: 'call-script', name: 'codemode', arguments: { code: SCRIPT } };
      await rig.accepted(await rig.send(session.id, 'Script it', undefined, call));

      // Read the views while the script runs, then once it has ended.
      await waitFor(
        async () => Snapshot.parse(JSON.parse(await read(rig.conversation(session.id) + '/snapshot'))).session,
        (shown) => runEnded(shown),
      );
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      assert.ok((rig.bodies.at(-1) ?? '').includes(PNG), 'the image reached the model, so Pi stored its base64');

      const history = HistoryResponse.parse(
        JSON.parse(await read(rig.conversation(session.id) + '/history?limit=100')),
      );

      const script = history.entries.find((entry) => entry.kind === 'tool' && entry.toolCallId === 'call-script');
      assert.equal(script?.kind, 'tool');
      assert.equal(script.outcome.kind, 'succeeded', JSON.stringify(script.outcome));
      assert.deepEqual(script.images, [{ index: 0, mediaType: 'image/png' }]);
      assert.match(JSON.stringify(script.native), /"type":"image","mimeType":"image\/png"/);

      const served = await rig.api(imagePath(session.id, 'call-script', 0));
      assert.equal(served.status, 200);
      assert.equal(served.headers.get('Content-Type'), 'image/png');
      assert.match(served.headers.get('Cache-Control') ?? '', /^private/);
      assert.deepEqual(Buffer.from(await served.arrayBuffer()), Buffer.from(PNG, 'base64'));

      await missing(imagePath(session.id, 'call-script', 1), 'not_found');
      await missing(imagePath(session.id, 'call-unknown', 0), 'not_found');
      await missing(
        imagePath(session.id, 'call-script', 0).replace('/conversations/1/', '/conversations/99/'),
        'conversation_not_found',
      );

      const piDatabases = async () => {
        let count = 0;

        for (const path of await threadDatabases(rig.storage)) {
          const database = new DatabaseSync(path, { readOnly: true });
          const tables = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
          database.close();

          if (tables.some(({ name }) => name !== '__miniflare_do_name')) count++;
        }

        return count;
      };

      const before = await piDatabases();
      await missing(imagePath(crypto.randomUUID(), 'call-script', 0), 'session_not_found');
      assert.equal(await piDatabases(), before, 'an unknown session writes nothing');
      assert.equal((await rig.api(imagePath(session.id, 'call-script', -1))).status, 400);

      await read(rig.conversation(session.id) + '/snapshot');
      await read(`/v1/sessions/${session.id}`);
      await read('/v1/sessions');
      // The stream sends the committed entry a frame after the run ends.
      await waitFor(
        () => frames.arrived(),
        (text) => text.includes('"images":[{"index":0,"mediaType":"image/png"}]'),
      );
      stop.abort();
      const stream = await frames.done;
      assert.match(stream, /"toolCallId":"call-script"/);

      for (const payload of [...payloads, stream]) {
        assert.equal(payload.includes(PNG.slice(0, 40)), false, 'no payload carries the image base64');
      }
    } finally {
      stop.abort();
      await rig.close();
    }
  },
);
