/**
 * Path: server/test/attachments.test.ts
 * Used by: bun run test.
 * Purpose: Images in messages: the model gets their exact bytes in every request, every client sees image blocks, downloads come back byte for byte, no other response or stored row holds image bytes, and a queued or cancelled message keeps its images.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

import { ApiError, CancelRunResponse, type Entry, HistoryResponse, Snapshot } from '@cloud-swe/protocol';
import { ATTACHMENT_LIMITS } from '@cloud-swe/protocol/attachments';
import { UNSENT_UPLOAD_LIMIT } from '@cloud-swe/protocol/storage';
import { z } from 'zod';

import { gif, jpeg, png, webp } from './images.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { headers, model, storedText, waitFor } from './rig.ts';

const auth = { Authorization: headers.Authorization };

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

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

const attachmentPath = (sessionId: string, id: string, original = false) =>
  `/v1/sessions/${sessionId}/attachments/${id}${original ? '/original' : ''}`;

const upload = (rig: Rig, sessionId: string, id: string, body: Buffer, type = 'image/png', original = false) =>
  fetch(new URL(attachmentPath(sessionId, id, original), rig.base()), {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': type },
    body,
  });

const download = (rig: Rig, sessionId: string, id: string, original = false) =>
  fetch(new URL(attachmentPath(sessionId, id, original), rig.base()), { headers: auth });

async function errorCode(response: Response) {
  return ApiError.parse(await response.json()).error.code;
}

async function assertDownloads(rig: Rig, sessionId: string, id: string, bytes: Buffer, original = false) {
  const response = await download(rig, sessionId, id, original);

  assert.equal(response.status, 200, `download ${id}`);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `the bytes of ${id} come back unchanged`);
}

test(
  'a message with images reaches the model with their bytes, every client sees image blocks, and nothing else holds them',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();

      const images = [
        { id: crypto.randomUUID(), mediaType: 'image/png', bytes: png(modelEdge, 1200, 16 * 1024) },
        { id: crypto.randomUUID(), mediaType: 'image/jpeg', bytes: jpeg(1200, modelEdge, 16 * 1024) },
        { id: crypto.randomUUID(), mediaType: 'image/webp', bytes: webp(2000, 2000, 16 * 1024) },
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
        const response = await upload(rig, session.id, id, bytes, mediaType);
        assert.equal(response.status, 201);
        responses.push(await response.text());
      }

      const storedOriginal = await upload(rig, session.id, images[0]?.id ?? '', original, 'image/jpeg', true);
      assert.equal(storedOriginal.status, 201);

      const unknown = await rig.api(rig.conversation(session.id) + '/messages', {
        operationId: crypto.randomUUID(),
        text: 'look',
        attachments: [crypto.randomUUID()],
      });

      assert.equal(unknown.status, 404);
      assert.equal(await errorCode(unknown), 'attachment_not_found');

      const text = 'What is in these pictures?';
      const ids = images.map(({ id }) => id);

      const sent = await rig.api(rig.conversation(session.id) + '/messages', {
        operationId: crypto.randomUUID(),
        text,
        attachments: ids,
      });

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

      const again = await rig.api(rig.conversation(session.id, fork) + '/messages', {
        operationId: crypto.randomUUID(),
        text: 'And this one again?',
        attachments: [ids[2] ?? ''],
      });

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
    } finally {
      await rig.close();
    }
  },
);

test(
  'queued and cancelled messages keep their images, named images are never evicted, and unsent uploads are bounded',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const calls: Array<() => void> = [];

    rig.setAnswer(
      (_body, request) =>
        new Promise<Response>((resolve) => {
          const finish = () => resolve(modelAnswer(model.id));
          calls.push(finish);
          request.signal.addEventListener('abort', finish, { once: true });
        }),
    );

    try {
      const session = await rig.create();
      const images = [crypto.randomUUID(), crypto.randomUUID()];
      const bytes = images.map(() => png(100, 100));

      for (const [index, id] of images.entries()) {
        assert.equal((await upload(rig, session.id, id, bytes[index] ?? Buffer.alloc(0))).status, 201);
      }

      const messages = rig.conversation(session.id) + '/messages';
      await rig.accepted(await rig.api(messages, { operationId: crypto.randomUUID(), text: 'first' }));
      await waitFor(() => calls[0]);

      const queued = await rig.accepted(
        await rig.api(messages, {
          operationId: crypto.randomUUID(),
          text: 'later',
          mode: 'followUp',
          attachments: images,
        }),
      );

      const pending = (await rig.session(session.id)).pending;
      assert.deepEqual(pending.find(({ operationId }) => operationId === queued.operationId)?.attachments, images);

      // Cancelling the queued message hands its draft back with its images, which are still there to send again.
      const cancelled = await rig.api(rig.conversation(session.id) + '/cancel', {
        operationId: crypto.randomUUID(),
        runId: queued.runId,
      });

      assert.equal(cancelled.status, 202, await cancelled.clone().text());
      assert.deepEqual(CancelRunResponse.parse(await cancelled.json()).restoredMessages, [
        { operationId: queued.operationId, mode: 'followUp', text: 'later', attachments: images },
      ]);

      calls[0]?.();
      await rig.settled(session.id);

      // Past the bound, each new upload removes the oldest unsent one with its files; named ones stay.
      const later = Array.from({ length: UNSENT_UPLOAD_LIMIT + 1 }, () => crypto.randomUUID());

      for (const id of later) assert.equal((await upload(rig, session.id, id, png(10, 10))).status, 201);

      const [oldest, newer] = later;
      assert.equal((await download(rig, session.id, oldest ?? '')).status, 404);
      assert.equal((await download(rig, session.id, newer ?? '')).status, 200);

      for (const [index, id] of images.entries()) {
        await assertDownloads(rig, session.id, id, bytes[index] ?? Buffer.alloc(0));
      }

      const resend = await rig.api(messages, {
        operationId: crypto.randomUUID(),
        text: 'later',
        attachments: [oldest ?? ''],
      });

      assert.equal(resend.status, 404);
      assert.equal(await errorCode(resend), 'attachment_not_found');

      // The cancelled draft's images send again as they are.
      await rig.accepted(
        await rig.api(messages, { operationId: crypto.randomUUID(), text: 'later', attachments: images }),
      );
      await waitFor(() => calls[1]);
      calls[1]?.();
      await rig.settled(session.id);
    } finally {
      await rig.close();
    }
  },
);
