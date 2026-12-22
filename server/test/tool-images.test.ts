/**
 * Path: server/test/tool-images.test.ts
 * Used by: bun run test.
 * Purpose: Every image a tool returns (`read`, a code-mode script's `image()`, a nested call) becomes an attachment of the session: the model gets its bytes, or a note for one it would refuse or that no longer fits, the app gets `{ attachmentId, mediaType }` and the exact bytes, and no base64 reaches a response, log or stored record.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import { HistoryResponse, Snapshot } from '@cloud-swe/protocol';
import type { ImageContent, Message } from '@earendil-works/pi-ai';
import { z } from 'zod';

import { Attachments } from '../src/attachments.ts';
import { withheldNote } from '../src/image-size.ts';
import { imageRef, withImages } from '../src/sessions/image-refs.ts';
import { imageStore, toolImages } from '../src/sessions/tool-images.ts';
import { memoryDb } from './fakes.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { type Call, printed, storedText, waitFor } from './rig.ts';
import { sandboxRun } from './sandbox-reader.ts';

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

test('a result lists its attachment images in order, once each, and loses image data', () => {
  const first = '0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c';
  const second = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const shot = (data: string, mimeType = 'image/png') => ({ type: 'image', data, mimeType });

  const shown = toolImages({
    content: [{ type: 'text', text: 'see' }, shot(imageRef(first)), shot('AAAA')],
    details: { calls: [{ result: shot(imageRef(second), 'image/gif') }] },
    structuredOutput: [shot(imageRef(first)), shot(imageRef('not-an-id'))],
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
  const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-images-'));

  try {
    // A file where the attachments folder goes, so writing the image fails.
    await writeFile(join(dataDir, 'attachments'), '');
    const store = imageStore(new Attachments(memoryDb(), dataDir, crypto.randomUUID()));

    const logs = await printed(async () => {
      assert.deepEqual(await store({ data: png(2, 2).toString('base64'), mimeType: 'image/png' }), {
        type: 'text',
        text: 'An image could not be stored, so it was dropped.',
      });
    });

    assert.match(logs, /Tool image store failed/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('an image the model would refuse gets a note, and one it takes gets none', () => {
  assert.equal(withheldNote(png(3000, 2), 'image/png'), null);
  assert.match(withheldNote(png(3001, 1, 'black'), 'image/png') ?? '', /3001x1.*3000/);
  assert.match(withheldNote(new Uint8Array(7_500_001), 'image/jpeg') ?? '', /7\.5 MB/);
  assert.match(withheldNote(Buffer.from('not an image'), 'image/webp') ?? '', /not a readable WEBP/);
});

test('a model request gets the newest images that fit, and a note for each one left out', async () => {
  const image = (id: string): ImageContent => ({ type: 'image', data: imageRef(id), mimeType: 'image/png' });
  const inline: ImageContent = { type: 'image', data: 'AAAA', mimeType: 'image/png' };

  const messages: Message[] = [
    { role: 'user', content: [{ type: 'text', text: 'look' }, image('oldest'), image('older')], timestamp: 1 },
    { role: 'user', content: 'plain text', timestamp: 2 },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [image('refused'), inline, image('newest')],
      isError: false,
      timestamp: 3,
    },
  ];

  const read: string[] = [];

  const shown = await withImages(
    messages,
    async (id) => {
      read.push(id);

      return id === 'refused' ? { note: 'too big' } : { data: id.padEnd(40, '.'), mimeType: 'image/png' };
    },
    100,
  );

  const sent = (id: string) => ({ type: 'image', data: id.padEnd(40, '.'), mimeType: 'image/png' });
  const [first, second, third] = shown.map(({ content }) => content);
  assert.deepEqual(third, [{ type: 'text', text: 'too big' }, inline, sent('newest')]);
  assert.equal(second, 'plain text');
  assert.ok(Array.isArray(first));
  assert.deepEqual([first[0], first[2]], [{ type: 'text', text: 'look' }, sent('older')]);
  assert.match(first[1]?.type === 'text' ? first[1].text : '', /left out/);
  assert.deepEqual(messages[0]?.content[1], image('oldest'), "Pi's own messages keep their references");

  // Once one is left out, the rest are too, without reading their files.
  read.length = 0;
  await withImages(messages, async (id) => (read.push(id), { data: 'x'.repeat(60), mimeType: 'image/png' }), 50);
  assert.deepEqual(read, ['newest']);
});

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

  return z.union([z.string(), z.array(RequestBlock)]).parse(result?.content);
}

/** The databases' files as they are on disk, which also hold what a deleted row leaves behind. */
async function databaseFiles(dataDir: string) {
  const names = (await readdir(dataDir, { recursive: true })).filter((name) => /\.db(-wal)?$/.test(name));

  return Buffer.concat(await Promise.all(names.map((name) => readFile(join(dataDir, name))))).toString('latin1');
}

/** A script that shows `images` with `image()`, reads `nested.png` as a nested call, and waits while it is running. */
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
await tools.bash({ command: 'while [ ! -f release ]; do sleep 0.05; done' });
return 'done';`;
}

test(
  'the images of `read`, a script and its nested calls become attachments: the model gets their bytes or a note, the app references, and nothing else holds them',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    // The model refuses the wide ones.
    const images = {
      shot: png(3, 2),
      wide: png(3001, 1, 'black'),
      nested: png(5, 2),
      drawn: png(4, 3),
      drawnWide: png(3002, 1, 'black'),
    };

    const payloads: string[] = [];

    const read = async (path: string) => {
      const text = await (await rig.api(path)).text();
      payloads.push(text);

      return text;
    };

    const readFile = (name: string): Call => ({ id: `call-${name}`, name: 'read', arguments: { path: `${name}.png` } });

    /** The images the model was sent as the result of `callId`, which holds a note for the one it would refuse. */
    const sentImages = (callId: string) => {
      const content = resultContent(rig.bodies.at(-1) ?? '', callId);
      assert.ok(Array.isArray(content));

      return content.filter(({ type }) => type === 'image').map(({ source }) => source);
    };

    const source = (bytes: Buffer) => ({ type: 'base64', media_type: 'image/png', data: bytes.toString('base64') });

    try {
      const logs = await printed(async () => {
        const session = await rig.create();
        const stream = await rig.events(session.id);

        for (const name of ['shot', 'wide', 'nested'] as const) {
          const written = await sandboxRun(
            session.workspace.id,
            `printf %s ${images[name].toString('base64')} | base64 -d > ${name}.png`,
          );

          assert.equal(written.code, 0);
        }

        await rig.accepted(await rig.send(session.id, 'Look at them', undefined, [readFile('shot'), readFile('wide')]));
        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
        assert.deepEqual(sentImages('call-shot'), [source(images.shot)]);
        const refused = JSON.stringify(resultContent(rig.bodies.at(-1) ?? '', 'call-wide'));
        assert.match(refused, /3001x1.*3000/);
        assert.equal(refused.includes('base64'), false);

        const code = script([images.drawn, images.drawnWide]);
        await rig.accepted(
          await rig.send(session.id, 'Draw them', undefined, {
            id: 'call-script',
            name: 'codemode',
            arguments: { code },
          }),
        );

        // The app sees a nested call's image while the script still runs.
        const nested = await waitFor(
          async () => {
            const snapshot = Snapshot.parse(JSON.parse(await read(rig.conversation(session.id) + '/snapshot')));

            return snapshot.live.tools.find((tool) => tool.name === 'read' && tool.parentToolCallId === 'call-script');
          },
          (tool) => (tool?.images.length ?? 0) > 0,
        );

        await sandboxRun(session.workspace.id, 'touch release');
        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
        assert.deepEqual(sentImages('call-script'), [source(images.drawn)]);
        assert.match(JSON.stringify(resultContent(rig.bodies.at(-1) ?? '', 'call-script')), /3002x1.*3000/);

        const history = HistoryResponse.parse(
          JSON.parse(await read(rig.conversation(session.id) + '/history?limit=100')),
        );

        const listed = (callId: string) =>
          history.entries.flatMap((entry) =>
            entry.kind === 'tool' && entry.toolCallId === callId ? entry.images : [],
          );

        // The app gets every one, those the model refused included.
        const expected = [
          [listed('call-shot'), [images.shot]],
          [listed('call-wide'), [images.wide]],
          [listed('call-script'), [images.drawn, images.drawnWide]],
          [nested?.images ?? [], [images.nested]],
        ] as const;

        for (const [shown, files] of expected) {
          assert.equal(shown.length, files.length);

          for (const [index, bytes] of files.entries()) {
            assert.equal(shown[index]?.mediaType, 'image/png');
            const response = await rig.api(`/v1/sessions/${session.id}/attachments/${shown[index].attachmentId}`);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('Content-Type'), 'image/png');
            assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), 'the image comes back unchanged');
          }
        }

        const attached = ['call-shot', 'call-wide', 'call-script'].flatMap(listed);

        // One wait for them all: the entries can arrive in one event, and a second wait would never see another.
        await stream.until(({ history: { entries } }) =>
          attached.every(({ attachmentId }) =>
            entries.some(
              (entry) => entry.kind === 'tool' && entry.images.some((image) => image.attachmentId === attachmentId),
            ),
          ),
        );

        assert.equal((await readdir(join(rig.dataDir, 'attachments', session.id))).length, 5);
        await read(rig.conversation(session.id) + '/snapshot');
        await read(`/v1/sessions/${session.id}`);
        await read('/v1/sessions');
        payloads.push(JSON.stringify(stream.received.map(({ event }) => event)));
        await stream.close();
      });

      const stored = await storedText(rig.dataDir);
      const files = await databaseFiles(rig.dataDir);
      assert.ok(stored.includes(imageRef('')), 'the scan finds the references the records hold instead');
      assert.ok(files.includes(imageRef('')), 'so does the scan of the files');

      for (const bytes of Object.values(images)) {
        const prefix = bytes.toString('base64').slice(0, 40);

        for (const text of [...payloads, logs, stored, files])
          assert.equal(text.includes(prefix), false, 'no response, event, log or stored record carries image base64');
      }
    } finally {
      await rig.close();
    }
  },
);
