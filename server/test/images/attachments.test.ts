import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

import { type Entry, HistoryResponse, Snapshot } from '@cloud-swe/protocol';
import { ATTACHMENT_LIMITS } from '@cloud-swe/protocol/attachments';
import { z } from 'zod';

import { UNSENT_UPLOAD_LIMIT } from '../../src/images/attachments.ts';
import { holdModel } from '../support/held-rig.ts';
import { download, gif, jpeg, png, upload, webp } from '../support/images.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { refusal, storedText } from '../support/rig.ts';

const { modelEdge } = ATTACHMENT_LIMITS;

const SentImage = z.object({
  type: z.literal('image'),
  source: z.strictObject({ type: z.literal('base64'), media_type: z.string(), data: z.string() }),
});

// A captured Anthropic request's messages; the one with images holds the text, then the images.
const ModelRequest = z.object({ messages: z.array(z.object({ content: z.unknown() })) });

const ImageMessage = z.tuple([z.object({ type: z.literal('text'), text: z.string() })], SentImage);

/** Each message of a model request that carries images: its text, then its images. */
const imageMessages = (body: string) =>
  ModelRequest.parse(JSON.parse(body)).messages.flatMap(({ content }) => {
    const parsed = ImageMessage.safeParse(content);

    return parsed.success && parsed.data.length > 1 ? [parsed.data] : [];
  });

async function assertDownloads(rig: Rig, sessionId: string, id: string, bytes: Buffer, original = false) {
  const response = await download(rig.base(), sessionId, id, original);

  assert.equal(response.status, 200, `download ${id}`);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `the bytes of ${id} come back unchanged`);
}

test('a message with images reaches the model with their bytes, every client sees image blocks, and nothing else holds them', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();

  const images = [
    { id: crypto.randomUUID(), mediaType: 'image/png', bytes: png(modelEdge, 1200, 16 * 1024) },
    { id: crypto.randomUUID(), mediaType: 'image/jpeg', bytes: await jpeg(1200, modelEdge) },
    { id: crypto.randomUUID(), mediaType: 'image/webp', bytes: await webp(2000, 2000) },
    { id: crypto.randomUUID(), mediaType: 'image/gif', bytes: gif(800, 600, 16 * 1024) },
    { id: crypto.randomUUID(), mediaType: 'image/png', bytes: png(64, 64, 16 * 1024) },
  ];

  assert.equal(images.length, ATTACHMENT_LIMITS.perMessage);
  const original = randomBytes(16 * 1024);
  // A slice of each image's bytes, raw and as base64: no stored row may hold either, no response the base64.
  const raw = images.map(({ bytes }) => bytes.subarray(4096, 4160).toString('latin1'));
  const encoded = images.map(({ bytes }) => bytes.toString('base64').slice(8192, 8256));
  const responses: string[] = [];
  const stream = await rig.events(session.id);

  for (const { id, bytes, mediaType } of images) {
    const response = await upload(rig.base(), session.id, id, bytes, mediaType);
    assert.equal(response.status, 201);
    responses.push(await response.text());
  }

  const storedOriginal = await upload(rig.base(), session.id, images[0]?.id ?? '', original, 'image/jpeg', true);
  assert.equal(storedOriginal.status, 201);

  const unknown = await rig.submit(session.id, { text: 'look', attachments: [crypto.randomUUID()] });

  assert.deepEqual(await refusal(unknown), { status: 404, code: 'attachment_not_found' });

  const text = 'What is in these pictures?';
  const ids = images.map(({ id }) => id);

  const sent = await rig.submit(session.id, { text, attachments: ids });

  responses.push(await sent.clone().text());
  await rig.accepted(sent);
  await rig.settled(session.id);

  // The model got the text, then the model copy of each image in order, never the original.
  const sentImages = images.map(({ mediaType, bytes }) => ({
    type: 'image',
    source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') },
  }));

  const [first] = imageMessages(rig.bodies[0] ?? '');
  assert.ok(first, 'one message of the model request carries the images');
  assert.equal(first[0].text, text);
  assert.deepEqual(first.slice(1), sentImages);

  const blocks = [
    { kind: 'text', text },
    ...images.map(({ id, mediaType }) => ({ kind: 'image', attachmentId: id, mediaType })),
  ];

  const userMessage = (entries: readonly Entry[]) =>
    entries.find((entry) => entry.kind === 'message' && entry.role === 'user');

  const withImages = (snapshot: Snapshot) => {
    const user = userMessage(snapshot.history.entries);

    return user?.kind === 'message' && user.content.length === blocks.length;
  };

  const streamed = await stream.until(withImages);

  const userOf = (entries: readonly Entry[]) => {
    const user = userMessage(entries);

    return user?.kind === 'message' ? user.content : undefined;
  };

  assert.deepEqual(userOf(streamed.history.entries), blocks);

  const snapshotResponse = await rig.api(rig.conversation(session.id) + '/snapshot');
  const snapshotText = await snapshotResponse.text();
  assert.deepEqual(userOf(Snapshot.parse(JSON.parse(snapshotText)).history.entries), blocks);

  const historyResponse = await rig.api(rig.conversation(session.id) + '/history?limit=100');
  const historyText = await historyResponse.text();
  const history = HistoryResponse.parse(JSON.parse(historyText));
  assert.deepEqual(userOf(history.entries), blocks);
  assert.ok(userMessage(history.entries)?.native, 'history still carries the native record');

  for (const { id, bytes } of images) await assertDownloads(rig, session.id, id, bytes);
  await assertDownloads(rig, session.id, ids[0] ?? '', original, true);

  // Going back to just after the message keeps the same images, which download by the same IDs.
  const user = history.entries.findIndex((entry) => entry === userMessage(history.entries));
  const answer = history.entries[user + 1];
  assert.ok(user >= 0 && answer);
  const fork = (await rig.rewind(session.id, answer.id)).conversationId;
  assert.deepEqual(userOf((await rig.snapshot(session.id, fork)).history.entries), blocks);

  // Every later request, after a restart too, carries the same images, so the prompt cache keeps matching.
  await stream.close();
  await rig.restart();

  const again = await rig.submit(session.id, { text: 'And this one again?', attachments: [ids[2] ?? ''] }, fork);

  responses.push(await again.clone().text());
  await rig.accepted(again);
  await rig.settled(session.id);
  const [kept, repeated] = imageMessages(rig.bodies.at(-1) ?? '');
  assert.deepEqual(kept?.slice(1), sentImages);
  assert.deepEqual(repeated?.slice(1), [sentImages[2]]);

  responses.push(
    snapshotText,
    historyText,
    await (await rig.api(rig.conversation(session.id) + '/snapshot')).text(),
    await (await rig.api(rig.conversation(session.id) + '/history?limit=100')).text(),
    await (await rig.api(`/v1/sessions/${session.id}`)).text(),
    await (await rig.api('/v1/sessions')).text(),
    JSON.stringify(stream.received.map(({ event }) => event)),
  );

  const stored = await storedText(rig.dataDir);
  // The scan finds what the databases do hold, so its misses below mean something.
  assert.ok(stored.includes('And this one again?'), 'the scan finds the stored message');

  for (const marker of encoded) {
    assert.equal(
      responses.some((body) => body.includes(marker)),
      false,
    );
    assert.equal(stored.includes(marker), false, 'no database holds an image as base64');
  }

  for (const marker of raw) assert.equal(stored.includes(marker), false, 'no database holds image bytes');
});

test('queued and cancelled messages keep their images, named images are never evicted, and unsent uploads are bounded', async () => {
  await using rig = await lifecycleRig();
  const { call } = holdModel(rig);

  const session = await rig.create();
  const images = [crypto.randomUUID(), crypto.randomUUID()];
  const bytes = images.map(() => png(100, 100));

  for (const [index, id] of images.entries()) {
    assert.equal((await upload(rig.base(), session.id, id, bytes[index] ?? Buffer.alloc(0))).status, 201);
  }

  await rig.accepted(await rig.submit(session.id, { text: 'first' }));
  const first = await call(0);

  const queued = await rig.accepted(
    await rig.submit(session.id, { text: 'later', mode: 'followUp', attachments: images }),
  );

  const pending = (await rig.session(session.id)).pending;
  assert.deepEqual(pending.find(({ operationId }) => operationId === queued.operationId)?.attachments, images);

  // Cancelling the queued message hands its draft back with its images, which are still there to send again.
  const cancelled = await rig.cancel(session.id, queued.runId);

  assert.deepEqual((await rig.cancelled(cancelled)).restoredMessages, [
    { operationId: queued.operationId, mode: 'followUp', text: 'later', attachments: images },
  ]);

  first.finish();
  await rig.settled(session.id);

  // Past the bound, each new upload removes the oldest unsent one with its files; named ones stay.
  const later = Array.from({ length: UNSENT_UPLOAD_LIMIT + 1 }, () => crypto.randomUUID());

  for (const id of later) assert.equal((await upload(rig.base(), session.id, id, png(10, 10))).status, 201);

  const [oldest, newer] = later;
  assert.equal((await download(rig.base(), session.id, oldest ?? '')).status, 404);
  assert.equal((await download(rig.base(), session.id, newer ?? '')).status, 200);

  for (const [index, id] of images.entries()) {
    await assertDownloads(rig, session.id, id, bytes[index] ?? Buffer.alloc(0));
  }

  const resend = await rig.submit(session.id, { text: 'later', attachments: [oldest ?? ''] });

  assert.deepEqual(await refusal(resend), { status: 404, code: 'attachment_not_found' });

  // The cancelled draft's images send again as they are.
  await rig.accepted(await rig.submit(session.id, { text: 'later', attachments: images }));
  (await call(1)).finish();
  await rig.settled(session.id);
});
