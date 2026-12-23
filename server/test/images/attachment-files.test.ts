import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import { ATTACHMENT_LIMITS, Attachment } from '@cloud-swe/protocol/attachments';

import { Attachments, UNSENT_UPLOAD_LIMIT } from '../../src/images/attachments.ts';
import { fakeSession, storedSession } from '../support/fakes.ts';
import { attachmentPath, download, gif, jpeg, png, upload, webp } from '../support/images.ts';
import { headers, refusal } from '../support/rig.ts';
import { type TestServer, testServer } from '../support/server.ts';

const { modelEdge } = ATTACHMENT_LIMITS;

/** An upload that declares `length` bytes and sends none: it must be refused before any of it is read. */
function declared(server: TestServer, sessionId: string, id: string, length: number, original = false) {
  return new Promise<Response>((resolve, reject) => {
    const sent = request(server.url(attachmentPath(sessionId, id, original)), {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'image/png', 'Content-Length': length },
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
  const response = await download(server.url('/'), sessionId, id, original);

  assert.equal(response.status, 200, `download ${id}`);
  assert.equal(response.headers.get('Content-Type'), mediaType);
  assert.match(response.headers.get('Cache-Control') ?? '', /^private, .*immutable/);
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `the bytes of ${id} come back unchanged`);
}

test('uploads: sign-in, the 404 first, type, size and pixel refusals', async () => {
  await using server = await testServer();

  const image = png(800, 600);
  const unknown = crypto.randomUUID();
  const id = crypto.randomUUID();

  for (const response of [
    await upload(server.url('/'), unknown, id, image, 'text/plain'),
    await declared(server, unknown, id, ATTACHMENT_LIMITS.modelBytes + 1),
    await download(server.url('/'), unknown, id),
  ]) {
    assert.deepEqual(await refusal(response), { status: 404, code: 'session_not_found' });
  }

  const session = newSession(server);

  for (const original of [false, true]) {
    const url = server.url(attachmentPath(session, id, original));
    assert.equal((await fetch(url, { method: 'PUT', body: image })).status, 401);
    assert.equal((await fetch(url)).status, 401);
  }

  assert.equal((await upload(server.url('/'), session, 'not-a-uuid', image)).status, 400);
  assert.equal((await upload(server.url('/'), session, id, new Uint8Array())).status, 400);
  assert.equal((await upload(server.url('/'), session, id, new Uint8Array(), 'image/png', true)).status, 400);

  // A type the model can't take, then bytes that are not an image of the type they claim.
  for (const [bytes, type] of [
    [image, 'text/plain'],
    [image, 'image/svg+xml'],
    [image, 'image/heic'],
    [randomBytes(1000), 'image/png'],
    [image, 'image/jpeg'],
    [image.subarray(0, 20), 'image/png'],
  ] as const) {
    const refused = await upload(server.url('/'), session, id, bytes, type);
    assert.deepEqual(await refusal(refused), { status: 415, code: 'attachment_type_unsupported' }, type);
  }

  for (const [bytes, type] of [
    [png(modelEdge + 1, 10), 'image/png'],
    [await jpeg(10, modelEdge + 1), 'image/jpeg'],
    [await webp(modelEdge + 1, 1), 'image/webp'],
    [gif(1, modelEdge + 1), 'image/gif'],
  ] as const) {
    const refused = await upload(server.url('/'), session, id, bytes, type);
    assert.deepEqual(await refusal(refused), { status: 422, code: 'attachment_dimensions_too_large' }, type);
  }

  for (const response of [
    await declared(server, session, id, ATTACHMENT_LIMITS.modelBytes + 1),
    await upload(server.url('/'), session, id, chunked(ATTACHMENT_LIMITS.modelBytes + 1)),
    await declared(server, session, id, ATTACHMENT_LIMITS.originalBytes + 1, true),
  ]) {
    assert.deepEqual(await refusal(response), { status: 413, code: 'attachment_too_large' });
  }

  assert.equal((await download(server.url('/'), session, id)).status, 404, 'no refused upload was stored');
  assert.deepEqual(await readdir(folder(server)).catch(() => []), [], 'nothing refused reached the disk');
});

test('both files of an upload are stored once, whatever is retried, and come back byte for byte', async () => {
  await using server = await testServer();

  const sessionId = newSession(server);
  const id = crypto.randomUUID();
  const image = png(800, 600);

  for (const [bytes, type] of [
    [await jpeg(modelEdge, modelEdge), 'image/jpeg'],
    [await webp(modelEdge, 1), 'image/webp'],
    [gif(1, modelEdge), 'image/gif'],
  ] as const) {
    assert.equal((await upload(server.url('/'), sessionId, crypto.randomUUID(), bytes, type)).status, 201, type);
  }

  // The same upload sent twice at once is stored once, and both answers describe it.
  const both = await Promise.all([
    upload(server.url('/'), sessionId, id, image),
    upload(server.url('/'), sessionId, id, image),
  ]);
  assert.deepEqual(both.map(({ status }) => status).toSorted(), [200, 201]);

  for (const response of both) {
    assert.deepEqual(Attachment.parse(await response.json()), { id, mediaType: 'image/png', bytes: image.length });
  }

  // The original may be larger than a model copy, and is not checked for pixels.
  const original = randomBytes(ATTACHMENT_LIMITS.modelBytes + 1000);
  assert.equal((await upload(server.url('/'), sessionId, id, original, 'image/jpeg', true)).status, 201);
  assert.equal((await upload(server.url('/'), sessionId, id, original, 'image/jpeg', true)).status, 200);

  for (const conflict of [
    await upload(server.url('/'), sessionId, id, png(800, 600)),
    await upload(server.url('/'), sessionId, id, await jpeg(800, 600), 'image/jpeg'),
    await upload(server.url('/'), sessionId, id, randomBytes(1000), 'image/jpeg', true),
    await upload(server.url('/'), sessionId, id, original, 'image/png', true),
  ]) {
    assert.deepEqual(await refusal(conflict), { status: 409, code: 'operation_conflict' });
  }

  const own = (await files(server, sessionId)).filter((name) => name.startsWith(id)).toSorted();
  assert.deepEqual(own, [`${id}.model`, `${id}.original`], 'a retry or a conflict leaves no copy');
  assert.equal((await stat(join(folder(server, sessionId), `${id}.model`))).mode & 0o777, 0o600);

  await server.restart();
  await assertDownloads(server, { sessionId, id }, image, 'image/png');
  await assertDownloads(server, { sessionId, id, original: true }, original, 'image/jpeg');

  // An original alone doesn't make a model copy, and another session doesn't have it.
  const alone = crypto.randomUUID();
  assert.equal((await upload(server.url('/'), sessionId, alone, chunked(3000), 'image/webp', true)).status, 201);
  assert.deepEqual(await refusal(await download(server.url('/'), sessionId, alone)), {
    status: 404,
    code: 'attachment_not_found',
  });
  assert.deepEqual(await refusal(await download(server.url('/'), newSession(server), id)), {
    status: 404,
    code: 'attachment_not_found',
  });
});

test('unsent uploads past the bound go oldest first with their files, and a sent one stays', async () => {
  await using server = await testServer();

  const sessionId = newSession(server);
  const attachments = new Attachments(server.services().db, server.dataDir, sessionId);
  const ids = Array.from({ length: UNSENT_UPLOAD_LIMIT }, () => crypto.randomUUID());
  const add = async (id: string) =>
    assert.equal((await upload(server.url('/'), sessionId, id, png(10, 10))).status, 201);
  const kept = async (id: string) => (await download(server.url('/'), sessionId, id)).status === 200;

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
});
