/**
 * Path: server/test/tool-images.test.ts
 * Used by: pnpm test.
 * Purpose: Every image a tool returns (`read`, a code-mode script's `image()`, a nested call) is stored in R2 under the session's prefix as an attachment: the model gets its URL, or a note for one it would refuse, the app gets `{ attachmentId, mediaType }` and its exact bytes, and no base64, key or bucket address reaches a response, log or Pi record.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import { HistoryResponse, SessionEvent, Snapshot, type ToolActivity } from '@cloud-swe/protocol';
import { z } from 'zod';

import { linkImages, withheldNote } from '../src/sessions/attachments.ts';
import { imageStore, toolImages } from '../src/sessions/tool-images.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { headers, printed, sandboxRun, threadDatabases, waitFor } from './rig.ts';
import { PRINT_CONTROL } from './runtime.ts';

// The test Worker's ATTACHMENTS_PUBLIC_URL.
const PUBLIC_BASE = 'https://attachments.test';

/** A valid PNG of `width` by `height` RGB pixels: random ones, so each image's base64 is its own, or all black. */
function png(width: number, height: number, pixels: 'random' | 'black' = 'random') {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));

    return Buffer.concat([length, body, crc]);
  };

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;

  const row = () =>
    Buffer.concat([Buffer.from([0]), pixels === 'random' ? randomBytes(width * 3) : Buffer.alloc(width * 3)]);

  const rows = Buffer.concat(Array.from({ length: height }, row));

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// A tool image's data in Pi: the base64 of `cloud-swe-attachment:<id>`.
const marker = (id: string) => Buffer.from(`cloud-swe-attachment:${id}`).toString('base64');

test('a result lists its attachment images in order, once each, and loses image data', () => {
  const first = '0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c';
  const second = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const shot = (data: string, mimeType = 'image/png') => ({ type: 'image', data, mimeType });

  const shown = toolImages({
    content: [{ type: 'text', text: 'see' }, shot(marker(first)), shot('AAAA')],
    details: { calls: [{ result: shot(`attachment:${second}`, 'image/gif') }] },
    structuredOutput: [shot(`attachment:${first}`), shot('attachment:not-an-id')],
  });

  assert.deepEqual(shown.images, [
    { attachmentId: first, mediaType: 'image/png' },
    { attachmentId: second, mediaType: 'image/gif' },
  ]);
  assert.deepEqual(shown.details, { calls: [{ result: { type: 'image', mimeType: 'image/gif' } }] });
  assert.deepEqual(shown.structuredOutput, [
    { type: 'image', mimeType: 'image/png' },
    { type: 'image', mimeType: 'image/png' },
  ]);
  assert.deepEqual(toolImages({}), { details: undefined, structuredOutput: undefined, images: [] });
});

test('an image the store fails on becomes a note, never its base64', async () => {
  const down = () => Promise.reject(new Error('R2 is down'));

  // The session read is the store's first step, so it fails before anything is written.
  const host = { env: { ATTACHMENTS: { put: down }, ATTACHMENTS_PUBLIC_URL: PUBLIC_BASE }, storage: { get: down } };
  // SAFETY: the store reads the session first, which fails here, so no other member of the host is reached.
  const store = imageStore(host as never);

  assert.deepEqual(await store({ data: png(2, 2).toString('base64'), mimeType: 'image/png' }), {
    type: 'text',
    text: 'An image could not be stored, so it was dropped.',
  });
});

test('an image the model would refuse gets a note, and one it takes gets none', () => {
  assert.equal(withheldNote(png(3000, 2), 'image/png'), null);
  assert.equal(
    withheldNote(png(3001, 1, 'black'), 'image/png'),
    "This PNG image is 3001x1 px, over the model's limit of 3000 px a side, so it was not sent.",
  );
  assert.equal(
    withheldNote(new Uint8Array(7_500_001), 'image/jpeg'),
    "This JPEG image is 7.5 MB, over the model's image limit of 7.5 MB, so it was not sent.",
  );
  assert.equal(
    withheldNote(Buffer.from('not an image'), 'image/webp'),
    'This file is not a readable WEBP image, so it was not sent.',
  );
});

test('placeholders in messages and tool results become URLs or notes, keeping their cache markers', async () => {
  // An upload's placeholder or a tool image's marker.
  const placeholder = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });

  const cache = { cache_control: { type: 'ephemeral' } };
  const inline = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };

  const linked = await linkImages(
    {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'look' }, placeholder('attachment:a')] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [placeholder(marker('b')), { ...placeholder(marker('c')), ...cache }, inline],
            },
            { type: 'tool_result', tool_use_id: 't2', content: 'plain text' },
          ],
        },
      ],
    },
    async (id) => (id === 'c' ? { note: 'too big' } : { url: `${PUBLIC_BASE}/${id}` }),
  );

  assert.deepEqual(linked.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'url', url: `${PUBLIC_BASE}/a` } },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 't1',
          content: [
            { type: 'image', source: { type: 'url', url: `${PUBLIC_BASE}/b` } },
            { type: 'text', text: 'too big', ...cache },
            inline,
          ],
        },
        { type: 'tool_result', tool_use_id: 't2', content: 'plain text' },
      ],
    },
  ]);
});

/** A script that shows `images` with `image()`, reads `shot.png` as a nested call, and waits while it is running. */
function script(images: readonly Buffer[]) {
  const shown = images.map(
    (bytes) => `image({ type: 'image', data: encode([${[...bytes].join(',')}]), mimeType: 'image/png' });`,
  );

  // The bytes are numbers the script encodes itself, so no base64 is in the call's arguments.
  return `const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const encode = (bytes) => {
  let data = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    data += abc[(n >> 18) & 63] + abc[(n >> 12) & 63] + (i + 1 < bytes.length ? abc[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? abc[n & 63] : '=');
  }
  return data;
};
${shown.join('\n')}
await tools.read({ path: 'nested.png' });
await tools.bash({ command: 'sleep 3' });
return 'done';`;
}

const RequestBlock = z.looseObject({ type: z.string() });

const ModelRequest = z.object({
  messages: z.array(z.object({ content: z.union([z.string(), z.array(RequestBlock)]) })),
});

/** The content of the tool result for `callId` in a captured model request. */
function resultContent(body: string, callId: string) {
  const blocks = ModelRequest.parse(JSON.parse(body)).messages.flatMap(({ content }) =>
    Array.isArray(content) ? content : [],
  );

  const result = blocks.find((block) => block.type === 'tool_result' && block.tool_use_id === callId);

  return z.array(RequestBlock).parse(result?.content);
}

/** Every row of the Thread's Pi tables (all but Durable Object storage's own), as text. */
async function piRecords(storage: string) {
  let text = '';

  for (const path of await threadDatabases(storage)) {
    const database = new DatabaseSync(path, { readOnly: true });

    try {
      const tables = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();

      for (const { name } of tables) {
        if (
          ['_cf_KV', '_cf_METADATA', '__miniflare_do_name'].includes(String(name)) ||
          String(name).startsWith('sqlite_')
        )
          continue;

        const rows = database.prepare(`SELECT * FROM "${String(name)}"`);
        // Some columns hold integers past Number's range.
        rows.setReadBigInts(true);

        for (const row of rows.all()) {
          for (const value of Object.values(row)) {
            text += value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value);
          }
        }
      }
    } finally {
      database.close();
    }
  }

  return text;
}

/** The Thread's SQLite files as they are on disk, its write-ahead logs included. */
async function threadFiles(storage: string) {
  const files = await Promise.all(
    (await threadDatabases(storage))
      .flatMap((path) => [path, `${path}-wal`])
      .map((path) => readFile(path).catch(() => Buffer.alloc(0))),
  );

  return Buffer.concat(files).toString('latin1');
}

test(
  'read, image() and a nested call store their images in R2: the model gets URLs or a note, the app attachment references, and nothing leaks',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const payloads: string[] = [];
    const images = { read: png(3, 2), shown: png(2, 2), wide: png(3001, 1, 'black'), nested: png(2, 3) };
    const base64 = Object.values(images).map((bytes) => bytes.toString('base64'));
    const keys: string[] = [];

    const read = async (path: string) => {
      const response = await rig.api(path);
      const text = await response.text();
      payloads.push(text);

      return text;
    };

    try {
      const logs = await printed(async () => {
        const session = await rig.create();
        assert.equal((await fetch(new URL(`/test/sessions/${session.id}/print`, rig.base()))).status, 204);
        const stop = new AbortController();
        let stream = '';
        let streamError: unknown;

        const frames = (async () => {
          const response = await fetch(new URL(rig.conversation(session.id) + '/events', rig.base()), {
            headers,
            signal: stop.signal,
          });

          const decoder = new TextDecoder();

          try {
            const reader = response.body?.getReader();

            for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
              stream += decoder.decode(chunk.value, { stream: true });
            }
          } catch (error) {
            // Asserted below: a failure elsewhere closes the rig, which ends the stream too.
            if (!stop.signal.aborted) streamError = error;
          }
        })();

        await waitFor(
          () => rig.boxState(session.workspace.id),
          (state) => state === 'running',
        );

        const write = (name: string, bytes: Buffer) =>
          sandboxRun(session.workspace.id, `printf %s ${bytes.toString('base64')} | base64 -d > ${name}`);

        assert.equal((await write('shot.png', images.read)).code, 0);
        assert.equal((await write('nested.png', images.nested)).code, 0);

        // `read` of an image file.
        await rig.accepted(
          await rig.send(session.id, 'Look at it', undefined, {
            id: 'call-read',
            name: 'read',
            arguments: { path: 'shot.png' },
          }),
        );
        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
        const readResult = resultContent(rig.bodies.at(-1) ?? '', 'call-read');
        const readImages = readResult.filter((block) => block.type === 'image');
        assert.equal(readImages.length, 1, JSON.stringify(readResult));
        const [readImage] = readImages;

        const readUrl = new URL(
          z.object({ source: z.object({ type: z.literal('url'), url: z.url() }) }).parse(readImage).source.url,
        );

        assert.equal(readUrl.origin, PUBLIC_BASE);
        keys.push(readUrl.pathname.slice(1));

        // A script's image() calls, one too wide for the model, and a nested read the app sees while the script runs.
        const call = { id: 'call-script', name: 'codemode', arguments: { code: script([images.shown, images.wide]) } };
        await rig.accepted(await rig.send(session.id, 'Script it', undefined, call));

        const nested = await waitFor(
          async () => {
            const snapshot = Snapshot.parse(JSON.parse(await read(rig.conversation(session.id) + '/snapshot')));

            return snapshot.live.tools.find((tool) => tool.name === 'read' && tool.parentToolCallId === 'call-script');
          },
          (tool) => (tool?.images.length ?? 0) > 0,
        );

        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
        const scriptResult = resultContent(rig.bodies.at(-1) ?? '', 'call-script');

        const urls = scriptResult.flatMap((block) =>
          block.type === 'image' ? [z.object({ source: z.object({ url: z.url() }) }).parse(block).source.url] : [],
        );

        assert.equal(urls.length, 1, 'only the image the model takes is sent');
        keys.push(new URL(urls[0] ?? '').pathname.slice(1));
        assert.ok(
          scriptResult.some(
            (block) =>
              block.type === 'text' &&
              block.text ===
                "This PNG image is 3001x1 px, over the model's limit of 3000 px a side, so it was not sent.",
          ),
          JSON.stringify(scriptResult),
        );

        const history = HistoryResponse.parse(
          JSON.parse(await read(rig.conversation(session.id) + '/history?limit=100')),
        );

        const tool = (id: string) =>
          history.entries.find(
            (entry): entry is Extract<typeof entry, { kind: 'tool' }> =>
              entry.kind === 'tool' && entry.toolCallId === id,
          );

        const listed = (activity: Pick<ToolActivity, 'images'> | undefined) =>
          activity?.images.map(({ attachmentId }) => attachmentId) ?? [];

        const readIds = listed(tool('call-read'));
        const scriptIds = listed(tool('call-script'));
        const nestedIds = listed(nested);
        assert.equal(readIds.length, 1);
        assert.equal(scriptIds.length, 2);
        assert.equal(nestedIds.length, 1);
        assert.ok(
          [
            ...(tool('call-read')?.images ?? []),
            ...(tool('call-script')?.images ?? []),
            ...(nested?.images ?? []),
          ].every(({ mediaType }) => mediaType === 'image/png'),
        );

        // Each attachment returns its exact bytes, from an object under the session's prefix, which goes with the session.
        const expected = [
          [readIds[0], images.read],
          [scriptIds[0], images.shown],
          [scriptIds[1], images.wide],
          [nestedIds[0], images.nested],
        ] as const;

        for (const [id, bytes] of expected) {
          const response = await rig.api(`/v1/sessions/${session.id}/attachments/${id}`);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get('Content-Type'), 'image/png');
          assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `attachment ${id} returns its bytes`);
        }

        const objects = (await (await rig.attachments()).list()).objects.map(({ key }) => key);
        assert.equal(objects.length, 4);
        assert.ok(
          objects.every((key) => key.startsWith(`${session.id}/`)),
          'every tool image is under the session prefix',
        );
        keys.push(...objects);

        await read(`/v1/sessions/${session.id}`);
        await read('/v1/sessions');
        // The stream sends the committed entry a frame after the run ends.
        await waitFor(
          () => stream,
          (text) => text.includes('"toolCallId":"call-script"') && text.includes(scriptIds[1] ?? 'missing'),
        );
        stop.abort();
        await frames;
        assert.equal(streamError, undefined);
        assert.match(stream, /"toolCallId":"call-script"/);

        for (const line of stream.split('\n'))
          if (line.startsWith('data: ')) SessionEvent.parse(JSON.parse(line.slice(6)));
        payloads.push(stream);
      });

      const pi = await piRecords(rig.storage);
      const files = await threadFiles(rig.storage);
      assert.ok(pi.includes(marker('')), 'the Pi records hold tool images as attachments');
      assert.ok(files.includes(marker('')), 'the file scan finds what the Pi records hold');

      for (const data of base64) {
        const prefix = data.slice(0, 40);

        for (const payload of payloads)
          assert.equal(payload.includes(prefix), false, 'no response or event carries image base64');
        assert.equal(files.includes(prefix), false, 'no Thread row carries image base64');
        assert.equal(
          rig.bodies.some((body) => body.includes(prefix)),
          false,
          'no model request carries image base64',
        );
      }

      assert.ok(logs.includes(PRINT_CONTROL), "the Thread's own output is captured");

      for (const secret of [PUBLIC_BASE, ...keys.map((key) => key.split('/').at(-1) ?? 'missing')]) {
        for (const text of [...payloads, logs, pi])
          assert.equal(text.includes(secret), false, `nothing names ${secret}`);
      }
    } finally {
      await rig.close();
    }
  },
);
