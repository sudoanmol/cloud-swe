import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { HistoryResponse, ModelProvider } from '@cloud-swe/protocol';
import type { ImageContent, Message } from '@earendil-works/pi-ai';
import { z } from 'zod';

import { imageRef } from '../../src/harness/entries.ts';
import type { RunnerHost } from '../../src/harness/runner.ts';
import { defineTool } from '../../src/harness/tools.ts';
import { Attachments } from '../../src/images/attachments.ts';
import type { ModelImage } from '../../src/images/attachments.ts';
import { keepImages } from '../../src/images/capture.ts';
import { imagesLeftOut, toolImages, withImages } from '../../src/images/image-refs.ts';
import { withheldNote } from '../../src/images/image-size.ts';
import { imageRoom, sessionModels } from '../../src/sessions/pi-models.ts';
import { memoryDb, storedSession } from '../support/fakes.ts';
import { realPng } from '../support/images.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { breaksAt, LABS } from '../support/prompt-cache.ts';
import { answering } from '../support/providers.ts';
import { type Call, call, printed, storedText } from '../support/rig.ts';
import { runnerRig } from '../support/runner-rig.ts';
import { sandboxRun } from '../support/sandbox-reader.ts';
import { answerFetch, realFetch } from '../support/server.ts';

const BLACK = [0, 0, 0] as const;

test('a result lists its attachment images in order, once each', () => {
  const first = '0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c';
  const second = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const shot = (data: string, mimeType = 'image/png') => ({ type: 'image' as const, data, mimeType });

  const shown = toolImages({
    content: [
      { type: 'text', text: 'see' },
      shot(imageRef(first)),
      shot('AAAA'),
      shot(imageRef(second), 'image/gif'),
      shot(imageRef(first)),
      shot(imageRef('not-an-id')),
    ],
  });

  assert.deepEqual(shown, [
    { attachmentId: first, mediaType: 'image/png' },
    { attachmentId: second, mediaType: 'image/gif' },
  ]);
});

test('an image the store fails on becomes a note, never its base64', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-images-'));

  try {
    // A file where the attachments folder goes, so writing the image fails.
    await writeFile(join(dataDir, 'attachments'), '');
    const keep = keepImages(new Attachments(memoryDb(), dataDir, crypto.randomUUID()));
    const image = { type: 'image' as const, data: realPng(2, 2).toString('base64'), mimeType: 'image/png' };

    const logs = await printed(async () => {
      const { content } = await keep({ toolName: 'read', content: [image], isError: false, diagnostics: [] });
      assert.deepEqual(content, [{ type: 'text', text: 'An image could not be stored, so it was dropped.' }]);
    });

    assert.match(logs, /Tool image store failed/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a result brings 20 images at most, of a type the model takes, and a chat holds 500 MB of them', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cloud-swe-images-'));

  try {
    const { db, id } = storedSession();
    const store = new Attachments(db, dataDir, id);
    const image = { type: 'image' as const, data: realPng(2, 2).toString('base64'), mimeType: 'image/png' };
    const text = { type: 'text' as const, text: 'seen' };
    const keep = async (images: number) => {
      const content = [...Array.from({ length: images }, () => ({ ...image })), text];

      return (await keepImages(store)({ toolName: 'read', content, isError: false, diagnostics: [] })).content;
    };

    const many = await keep(23);
    assert.equal(many.filter(({ type }) => type === 'image').length, 20);
    assert.deepEqual(many.slice(20), [text, { type: 'text', text: '3 more images were dropped: a result shows 20.' }]);

    const odd = [{ ...image, mimeType: 'x'.repeat(1_000_000) }];
    assert.deepEqual(
      (await keepImages(store)({ toolName: 'tool_call', content: odd, isError: false, diagnostics: [] })).content,
      [{ type: 'text', text: 'An image was dropped: the model takes PNG, JPEG, GIF and WebP.' }],
    );

    db.sql.query("UPDATE attachments SET record = json_set(record, '$.model.bytes', 25000000)").run();
    assert.deepEqual(await keep(1), [
      { type: 'text', text: 'An image was dropped: this chat holds as many as it can.' },
      text,
    ]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('an image the model would refuse gets a note, and one it takes gets none', async () => {
  assert.equal(await withheldNote(realPng(3000, 2), 'image/png'), null);
  assert.match((await withheldNote(realPng(3001, 1, BLACK), 'image/png')) ?? '', /3001x1.*3000/);
  assert.match((await withheldNote(new Uint8Array(7_500_001), 'image/jpeg')) ?? '', /7\.5 MB/);
  assert.match((await withheldNote(Buffer.from('not an image'), 'image/webp')) ?? '', /not a readable WEBP/);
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

  const images = {
    modelLength: (id: string) => (id === 'refused' ? 0 : 40),
    modelImage: async (id: string): Promise<ModelImage> => {
      read.push(id);

      return id === 'refused' ? { note: 'too big' } : { data: id.padEnd(40, '.'), mimeType: 'image/png' };
    },
  };

  const sent = (id: string) => ({ type: 'image', data: id.padEnd(40, '.'), mimeType: 'image/png' });
  const [first, second, third] = (await withImages(messages, images, 120)).map(({ content }) => content);
  assert.deepEqual(first, [{ type: 'text', text: 'look' }, sent('oldest'), sent('older')]);
  assert.equal(second, 'plain text');
  assert.deepEqual(third, [{ type: 'text', text: 'too big' }, inline, sent('newest')]);
  assert.deepEqual(messages[0]?.content[1], image('oldest'), 'the messages given keep their references');

  // One too many: the oldest go until half the room is free, and their files aren't read.
  read.length = 0;
  const [cut, , kept] = (await withImages(messages, images, 100)).map(({ content }) => content);
  assert.deepEqual(kept, third);
  assert.ok(Array.isArray(cut));
  for (const block of cut.slice(1)) assert.match(block.type === 'text' ? block.text : '', /left out/);
  assert.deepEqual(read, ['refused', 'newest']);

  const [, , none] = (await withImages(messages, images, 30)).map(({ content }) => content);
  assert.match(JSON.stringify(none), /left out/, 'one that is too large by itself');
});

for (const provider of ModelProvider.options)
  test(`images that no longer fit are left out in large steps, so that few requests to ${provider} begin another way`, async () => {
    const images = {
      modelLength: () => 10,
      modelImage: async (id: string) => ({ data: id.padEnd(10, '.'), mimeType: 'image/png' as const }),
    };

    const look = defineTool({
      name: 'look',
      description: 'Shows a picture',
      parameters: z.object({ at: z.number() }),
      execute: ({ at }) => ({ output: [{ type: 'image', data: imageRef(`${at}`), mimeType: 'image/png' }] }),
    });

    let looks = 0;
    const world = answering(() => ({
      text: 'word '.repeat(1000),
      calls: looks++ < 45 ? [call('look', { at: looks })] : [],
    }));
    answerFetch(world.outbound);
    const all = sessionModels({ modelKey: () => LABS[provider].key }, images);

    const models: RunnerHost['models'] = {
      // Beside the 4 MB that are kept free for text there is room for 200 characters of images.
      getModel: (...asked) => {
        const model = all.getModel(...asked);

        return model && { ...model, inputLimits: { maxRequestBytes: 4 * 1024 * 1024 + 200 } };
      },
      streamSimple: (...asked) => all.streamSimple(...asked),
    };

    await using rig = await runnerRig([look], {
      models,
      imagesLeftOut: (messages, model) => imagesLeftOut(messages, images, imageRoom(model)),
    });
    rig.transcript.setModel(rig.conversationId, LABS[provider].model);

    const logs = await printed(async () => {
      try {
        rig.send();
        await rig.idle();
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    const anew = world.asked.filter((asked, at) => {
      assert.ok(asked.images <= 20 && asked.images >= Math.min(at, 10), `${asked.images} images`);
      const before = world.asked[at - 1];

      return before && breaksAt(before, asked) !== undefined;
    });

    assert.equal(world.asked.length, 46);
    // Twenty fit, and ten more come between two cuts.
    assert.equal(anew.length, 3);
    assert.match(logs, /Run ended/);
    assert.doesNotMatch(logs, /Prompt cache lost/, 'it is meant to be');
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

test('the images `read` returns become attachments: the model gets their bytes or a note, the app references, and nothing else holds them', async () => {
  await using rig = await lifecycleRig();

  // The model refuses the wide one.
  const images = { shot: realPng(3, 2), wide: realPng(3001, 1, BLACK) };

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

  const logs = await printed(async () => {
    const session = await rig.create();
    const stream = await rig.events(session.id);

    for (const name of ['shot', 'wide'] as const) {
      const written = await sandboxRun(
        session.workspace.id,
        `printf %s ${images[name].toString('base64')} | base64 -d > ${name}.png`,
      );

      assert.equal(written.code, 0);
    }

    await rig.run(session.id, 'Look at them', [readFile('shot'), readFile('wide')]);
    assert.deepEqual(sentImages('call-shot'), [source(images.shot)]);
    const refused = JSON.stringify(resultContent(rig.bodies.at(-1) ?? '', 'call-wide'));
    assert.match(refused, /3001x1.*3000/);
    assert.equal(refused.includes('base64'), false);

    const history = HistoryResponse.parse(JSON.parse(await read(rig.conversation(session.id) + '/history?limit=100')));

    const listed = (callId: string) =>
      history.entries.flatMap((entry) => (entry.kind === 'tool' && entry.toolCallId === callId ? entry.images : []));

    // The app gets every one, those the model refused included.
    const expected = [
      [listed('call-shot'), [images.shot]],
      [listed('call-wide'), [images.wide]],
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

    const attached = ['call-shot', 'call-wide'].flatMap(listed);

    // One wait for them all: the entries can arrive in one event, and a second wait would never see another.
    await stream.until(({ history: { entries } }) =>
      attached.every(({ attachmentId }) =>
        entries.some(
          (entry) => entry.kind === 'tool' && entry.images.some((image) => image.attachmentId === attachmentId),
        ),
      ),
    );

    assert.equal((await readdir(join(rig.dataDir, 'attachments', session.id))).length, 2);
    payloads.push(JSON.stringify(await rig.snapshot(session.id)));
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
});
