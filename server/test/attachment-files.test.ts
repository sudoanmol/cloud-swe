/**
 * Path: server/test/attachment-files.test.ts
 * Used by: bun run test.
 * Purpose: Image uploads and downloads over HTTP: sign-in, refusals, both files, retries and conflicts, the bound on unsent uploads, and that every file on disk has a row and only the server's user can read it.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { ATTACHMENT_LIMITS, Attachment } from '@cloud-swe/protocol/attachments';
import { UNSENT_UPLOAD_LIMIT } from '@cloud-swe/protocol/storage';

import { Attachments } from '../src/attachments.ts';
import { fakeSession, storedSession } from './fakes.ts';
import { gif, jpeg, png, webp } from './images.ts';
import { type TestServer, testServer, token } from './server.ts';

const auth = { Authorization: `Bearer ${token}` };

const { modelEdge } = ATTACHMENT_LIMITS;

const attachmentPath = (sessionId: string, id: string, original = false) =>
  `/v1/sessions/${sessionId}/attachments/${id}${original ? '/original' : ''}`;

type Sent = Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;

const upload = (server: TestServer, sessionId: string, id: string, body: Sent, type = 'image/png', original = false) =>
  fetch(server.url(attachmentPath(sessionId, id, original)), {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': type },
    body,
  });

const download = (server: TestServer, sessionId: string, id: string, original = false) =>
  fetch(server.url(attachmentPath(sessionId, id, original)), { headers: auth });

/** An upload that declares `length` bytes and sends none: it must be refused before any of it is read. */
function declared(server: TestServer, sessionId: string, id: string, length: number, original = false) {
  return new Promise<Response>((resolve, reject) => {
    const sent = request(server.url(attachmentPath(sessionId, id, original)), {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'image/png', 'Content-Length': length },
    });

    sent.on('error', reject);
    sent.on('response', (response) => {
      const chunks: Buffer[] = [];

      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode }));
        sent.destroy();
      });
    });
    sent.flushHeaders();
  });
}

/** A body sent chunked, with no length for the limit to read up front. */
function chunked(size: number) {
  const chunk = randomBytes(256 * 1024);
  let left = size;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left <= 0) return controller.close();
      controller.enqueue(chunk.subarray(0, Math.min(left, chunk.length)));
      left -= chunk.length;
    },
  });
}

const errorCode = async (response: Response) => ApiError.parse(await response.json()).error.code;

const newSession = (server: TestServer) => storedSession(fakeSession(), server.services().db).id;

const folder = (server: TestServer, sessionId = '') => join(server.dataDir, 'attachments', sessionId);

/** The session's files on disk, as `<attachment>.<file>`. */
const files = (server: TestServer, sessionId: string) => readdir(folder(server, sessionId)).catch((): string[] => []);

async function assertDownloads(
  server: TestServer,
  { sessionId, id, original = false }: { sessionId: string; id: string; original?: boolean },
  bytes: Uint8Array,
  mediaType: string,
) {
  const response = await download(server, sessionId, id, original);

  assert.equal(response.status, 200, `download ${id}`);
  assert.equal(response.headers.get('Content-Type'), mediaType);
  assert.match(response.headers.get('Cache-Control') ?? '', /^private, .*immutable/);
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `the bytes of ${id} come back unchanged`);
}

test('uploads: sign-in, the 404 first, type, size and pixel refusals', async () => {
  const server = await testServer();

  try {
    const image = png(800, 600);
    const unknown = crypto.randomUUID();
    const id = crypto.randomUUID();

    for (const response of [
      await upload(server, unknown, id, image, 'text/plain'),
      await declared(server, unknown, id, ATTACHMENT_LIMITS.modelBytes + 1),
      await download(server, unknown, id),
    ]) {
      assert.equal(response.status, 404);
      assert.equal(await errorCode(response), 'session_not_found');
    }

    const session = newSession(server);

    for (const original of [false, true]) {
      const url = server.url(attachmentPath(session, id, original));
      assert.equal((await fetch(url, { method: 'PUT', body: image })).status, 401);
      assert.equal((await fetch(url)).status, 401);
    }

    assert.equal((await upload(server, session, 'not-a-uuid', image)).status, 400);
    assert.equal((await upload(server, session, id, new Uint8Array())).status, 400);
    assert.equal((await upload(server, session, id, new Uint8Array(), 'image/png', true)).status, 400);

    // A type the model can't take, then bytes that are not an image of the type they claim.
    for (const [bytes, type] of [
      [image, 'text/plain'],
      [image, 'image/svg+xml'],
      [image, 'image/heic'],
      [randomBytes(1000), 'image/png'],
      [image, 'image/jpeg'],
      [image.subarray(0, 20), 'image/png'],
    ] as const) {
      const refused = await upload(server, session, id, bytes, type);
      assert.equal(refused.status, 415, type);
      assert.equal(await errorCode(refused), 'attachment_type_unsupported');
    }

    for (const [bytes, type] of [
      [png(modelEdge + 1, 10), 'image/png'],
      [jpeg(10, modelEdge + 1), 'image/jpeg'],
      [webp(modelEdge + 1, 1), 'image/webp'],
      [gif(1, modelEdge + 1), 'image/gif'],
    ] as const) {
      const refused = await upload(server, session, id, bytes, type);
      assert.equal(refused.status, 422, type);
      assert.equal(await errorCode(refused), 'attachment_dimensions_too_large');
    }

    for (const response of [
      await declared(server, session, id, ATTACHMENT_LIMITS.modelBytes + 1),
      await upload(server, session, id, chunked(ATTACHMENT_LIMITS.modelBytes + 1)),
      await declared(server, session, id, ATTACHMENT_LIMITS.originalBytes + 1, true),
    ]) {
      assert.equal(response.status, 413);
      assert.equal(await errorCode(response), 'attachment_too_large');
    }

    assert.equal((await download(server, session, id)).status, 404, 'no refused upload was stored');
    assert.deepEqual(await readdir(folder(server)).catch(() => []), [], 'nothing refused reached the disk');
  } finally {
    await server.close();
  }
});

test('both files of an upload are stored once, whatever is retried, and come back byte for byte', async () => {
  const server = await testServer();

  try {
    const sessionId = newSession(server);
    const id = crypto.randomUUID();
    const image = png(800, 600);

    for (const [bytes, type] of [
      [jpeg(modelEdge, modelEdge), 'image/jpeg'],
      [webp(modelEdge, 1), 'image/webp'],
      [gif(1, modelEdge), 'image/gif'],
    ] as const) {
      assert.equal((await upload(server, sessionId, crypto.randomUUID(), bytes, type)).status, 201, type);
    }

    // The same upload sent twice at once is stored once, and both answers describe it.
    const both = await Promise.all([upload(server, sessionId, id, image), upload(server, sessionId, id, image)]);
    assert.deepEqual(both.map(({ status }) => status).toSorted(), [200, 201]);

    for (const response of both) {
      assert.deepEqual(Attachment.parse(await response.json()), { id, mediaType: 'image/png', bytes: image.length });
    }

    // The original may be larger than a model copy, and is not checked for pixels.
    const original = randomBytes(ATTACHMENT_LIMITS.modelBytes + 1000);
    assert.equal((await upload(server, sessionId, id, original, 'image/jpeg', true)).status, 201);
    assert.equal((await upload(server, sessionId, id, original, 'image/jpeg', true)).status, 200);

    for (const conflict of [
      await upload(server, sessionId, id, png(800, 600)),
      await upload(server, sessionId, id, jpeg(800, 600), 'image/jpeg'),
      await upload(server, sessionId, id, randomBytes(1000), 'image/jpeg', true),
      await upload(server, sessionId, id, original, 'image/png', true),
    ]) {
      assert.equal(conflict.status, 409);
      assert.equal(await errorCode(conflict), 'operation_conflict');
    }

    const own = (await files(server, sessionId)).filter((name) => name.startsWith(id)).toSorted();
    assert.deepEqual(own, [`${id}.model`, `${id}.original`], 'a retry or a conflict leaves no copy');
    assert.equal((await stat(join(folder(server, sessionId), `${id}.model`))).mode & 0o777, 0o600);

    await server.restart();
    await assertDownloads(server, { sessionId, id }, image, 'image/png');
    await assertDownloads(server, { sessionId, id, original: true }, original, 'image/jpeg');

    // An original alone doesn't make a model copy, and another session doesn't have it.
    const alone = crypto.randomUUID();
    assert.equal((await upload(server, sessionId, alone, chunked(3000), 'image/webp', true)).status, 201);
    assert.equal(await errorCode(await download(server, sessionId, alone)), 'attachment_not_found');
    assert.equal(await errorCode(await download(server, newSession(server), id)), 'attachment_not_found');
  } finally {
    await server.close();
  }
});

test('unsent uploads past the bound go oldest first with their files, and a sent one stays', async () => {
  const server = await testServer();

  try {
    const sessionId = newSession(server);
    const attachments = new Attachments(server.services().db, server.dataDir, sessionId);
    const ids = Array.from({ length: UNSENT_UPLOAD_LIMIT }, () => crypto.randomUUID());
    const add = async (id: string) => assert.equal((await upload(server, sessionId, id, png(10, 10))).status, 201);
    const kept = async (id: string) => (await download(server, sessionId, id)).status === 200;

    for (const id of ids) await add(id);
    const [sent = '', oldest = '', refused = ''] = ids;

    const missing = attachments.markSent([sent, crypto.randomUUID()]);
    assert.equal(missing, undefined, 'one unknown image refuses the message');
    assert.deepEqual(attachments.markSent([sent])?.marked, [sent]);
    assert.deepEqual(attachments.markSent([sent])?.marked, [], 'a retry marks nothing of its own');
    assert.deepEqual(attachments.markSent([refused])?.marked, [refused]);

    // Two are sent, so two more fit. A refused message's image comes back as the newest and pushes the oldest out.
    await add(crypto.randomUUID());
    await add(crypto.randomUUID());
    assert.equal(await kept(oldest), true);
    await attachments.unmarkSent([refused]);
    assert.equal(await kept(oldest), false);
    assert.equal(await kept(refused), true);
    assert.equal(await kept(sent), true);

    const image = png(10, 10);
    const shown = await attachments.addToolImage({ mediaType: 'image/png', bytes: image });
    assert.deepEqual(await attachments.modelImage(shown), {
      data: image.toString('base64'),
      mimeType: 'image/png',
    });
    const wide = await attachments.addToolImage({ mediaType: 'image/png', bytes: png(3001, 10) });
    assert.match(JSON.stringify(await attachments.modelImage(wide)), /3001x10 px, over the model's limit/);

    // Every file has its row and every row its file: UNSENT_UPLOAD_LIMIT unsent, one sent, two from the tool.
    assert.equal((await files(server, sessionId)).length, UNSENT_UPLOAD_LIMIT + 3);
    await attachments.removeAll();
    assert.deepEqual(await files(server, sessionId), []);
    // Every request carries the chat's images, so a lost file must not end every later run.
    assert.deepEqual(await attachments.modelImage(shown), { note: 'This image is no longer available.' });
  } finally {
    await server.close();
  }
});
