import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import { ATTACHMENT_LIMITS, Attachment } from '@cloud-swe/protocol/attachments';

import { Attachments } from '../../src/attachments/attachments.ts';
import { Uploads } from '../../src/attachments/uploads.ts';
import { fakeSession, storedSession } from '../support/fakes.ts';
import { attachmentPath, download, realPng, upload, uploadPath, waiting } from '../support/images.ts';
import { headers, refusal } from '../support/rig.ts';
import { type TestServer, testServer } from '../support/server.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const TEXT = { name: 'notes.txt', type: 'text/plain; charset=utf-8' };
const NOT_FOUND = { status: 404, code: 'attachment_not_found' };

/** An upload that declares `length` bytes and sends none: it must be refused before any of it is read. */
function declared(server: TestServer, id: string, length: number) {
  return new Promise<Response>((resolve, reject) => {
    const sent = request(server.url(uploadPath(id, 'big.bin')), {
      method: 'PUT',
      headers: { ...headers, 'Content-Length': length },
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
const chat = (server: TestServer, id: string) => new Attachments(server.services().db, server.dataDir, id);
const uploadsIn = (server: TestServer) => readdir(join(server.dataDir, 'uploads')).catch((): string[] => []);

test('uploads are refused without a sign-in, without a name or bytes, and over the limit, and leave nothing', async () => {
  await using server = await testServer();
  const id = crypto.randomUUID();
  const base = server.url('/');

  for (const method of ['PUT', 'GET', 'DELETE'])
    assert.equal((await fetch(server.url(uploadPath(id, 'a.txt')), { method })).status, 401, method);

  assert.equal((await upload(base, 'not-a-uuid', realPng(2, 2))).status, 400);
  assert.equal((await upload(base, id, new Uint8Array(), TEXT)).status, 400);
  assert.equal((await upload(base, id, realPng(2, 2), { name: '../escape' })).status, 400);
  assert.equal((await upload(base, id, realPng(2, 2), { name: '' })).status, 400);

  for (const response of [
    await declared(server, id, ATTACHMENT_LIMITS.fileBytes + 1),
    await upload(base, id, chunked(ATTACHMENT_LIMITS.fileBytes + 1), TEXT),
  ])
    assert.deepEqual(await refusal(response), { status: 413, code: 'attachment_too_large' });

  assert.deepEqual(await refusal(await waiting(base, id)), NOT_FOUND);
  assert.deepEqual(await uploadsIn(server), [], 'nothing refused stays on the disk');
});

test('a file of any type is stored once, whatever is retried, and the largest one comes back byte for byte', async () => {
  await using server = await testServer();
  const base = server.url('/');
  const id = crypto.randomUUID();
  const bytes = randomBytes(ATTACHMENT_LIMITS.fileBytes);
  const file = { name: 'Größe (1).tar.gz', type: 'application/gzip' };
  const expected = { id, kind: 'file', name: file.name, mediaType: file.type, bytes: bytes.length };

  // The same upload twice at once, as when a client gave up on one that still went on.
  const both = await Promise.all([upload(base, id, bytes, file), upload(base, id, bytes, file)]);
  assert.deepEqual(both.map(({ status }) => status).toSorted(), [200, 201]);
  for (const response of both) assert.deepEqual(Attachment.parse(await response.json()), expected);

  for (const conflict of [
    await upload(base, id, randomBytes(10), file),
    await upload(base, id, bytes, { ...file, name: 'other.tar.gz' }),
  ])
    assert.deepEqual(await refusal(conflict), { status: 409, code: 'operation_conflict' });

  assert.deepEqual(await uploadsIn(server), [`${id}.original`], 'a retry or a conflict leaves no copy');
  assert.equal((await stat(join(server.dataDir, 'uploads', `${id}.original`))).mode & 0o777, 0o600);

  await server.restart();
  assert.deepEqual(await (await waiting(server.url('/'), id)).json(), expected);
  assert.deepEqual(await refusal(await waiting(server.url('/'), id, { part: '/image' })), NOT_FOUND);

  const session = newSession(server);
  assert.deepEqual(chat(server, session).take([id]), [expected]);
  const back = await download(server.url('/'), session, id, true);
  assert.ok(Buffer.from(await back.arrayBuffer()).equals(bytes));
});

test('an image is known by its bytes, and any other file is only ever downloaded', async () => {
  await using server = await testServer();
  const base = server.url('/');
  const session = newSession(server);
  const image = realPng(40, 30);
  const page = Buffer.from('<script>alert(1)</script>');

  const files = [
    { body: image, name: 'shot.txt', type: 'text/plain', kind: 'image', mediaType: 'image/png' },
    { body: page, name: 'fake.png', type: 'image/png', kind: 'file', mediaType: 'image/png' },
    { body: page, name: "it's a *page*.html", type: 'text/html', kind: 'file', mediaType: 'text/html' },
    { body: image.subarray(0, 60), name: 'cut.png', type: 'image/png', kind: 'file', mediaType: 'image/png' },
    { body: page, name: 'odd', type: 'not a type', kind: 'file', mediaType: 'application/octet-stream' },
  ] as const;

  const ids: string[] = [];

  for (const { body, name, type, kind, mediaType } of files) {
    const id = crypto.randomUUID();
    ids.push(id);
    const response = await upload(base, id, new Uint8Array(body), { name, type });
    assert.deepEqual(await response.json(), { id, kind, name, mediaType, bytes: body.length }, name);
  }

  const [shot = '', fake = '', html = ''] = ids;
  const preview = await waiting(base, shot, { part: '/image' });
  assert.equal(preview.headers.get('Content-Type'), 'image/png');
  assert.ok(Buffer.from(await preview.arrayBuffer()).equals(image));

  assert.ok(chat(server, session).take(ids));
  const shown = await download(base, session, shot);
  assert.equal(shown.headers.get('Content-Type'), 'image/png');
  assert.match(shown.headers.get('Cache-Control') ?? '', /^private, .*immutable/);

  for (const id of [fake, html]) {
    const { headers: sent } = await download(base, session, id, true);
    assert.equal(sent.get('Content-Type'), 'application/octet-stream');
    assert.match(sent.get('Content-Disposition') ?? '', /^attachment;/);
  }

  const saved = await download(base, session, html, true);
  assert.equal(saved.headers.get('Content-Disposition'), "attachment; filename*=UTF-8''it%27s%20a%20%2Apage%2A.html");
  assert.equal(saved.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(await refusal(await download(base, session, html)), NOT_FOUND, 'a page has no picture');

  // Another chat doesn't have them, and an unknown one is a 404 of its own.
  assert.deepEqual(await refusal(await download(base, newSession(server), shot)), NOT_FOUND);
  const unknown = await fetch(server.url(attachmentPath(crypto.randomUUID(), shot)), { headers });
  assert.deepEqual(await refusal(unknown), { status: 404, code: 'session_not_found' });
});

test('a message takes all its uploads or none, and a chat keeps what it took', async () => {
  await using server = await testServer();
  const base = server.url('/');
  const session = newSession(server);
  const own = chat(server, session);
  const { db } = server.services();
  const [one, two, lost, half] = [0, 1, 2, 3].map(() => crypto.randomUUID()) as [string, string, string, string];
  for (const id of [one, two, lost, half]) assert.equal((await upload(base, id, realPng(4, 4))).status, 201);
  await rm(join(server.dataDir, 'uploads', `${lost}.original`));
  await rm(join(server.dataDir, 'uploads', `${half}.model`));

  assert.equal(own.take([one, crypto.randomUUID()]), undefined, 'one that was never uploaded');
  assert.equal(own.take([one, lost]), undefined, 'one whose file is gone');
  assert.equal(own.take([one, half]), undefined, 'one whose copy is gone');
  assert.equal((await waiting(base, half, { method: 'DELETE' })).status, 204);
  assert.equal((await waiting(base, one)).status, 200);

  // The write that admits the message is undone after the files were linked, and the message comes again.
  assert.throws(
    () =>
      db.transaction(() => {
        own.take([one, two]);
        throw new Error('undone');
      }),
    /undone/,
  );
  assert.equal((await waiting(base, one)).status, 200);
  const taken = own.take([two, one]);
  own.taken([two, one]);
  assert.deepEqual(
    taken?.map(({ id }) => id),
    [two, one],
  );
  assert.deepEqual(own.take([one, two]), taken?.toReversed(), 'it can name them again');

  assert.deepEqual(await refusal(await waiting(base, one)), NOT_FOUND);
  assert.equal(chat(server, newSession(server)).take([one]), undefined, 'they are of this chat alone');
  assert.deepEqual(
    (await uploadsIn(server)).filter((name) => !name.startsWith(lost)),
    [],
  );
  assert.equal((await download(base, session, one)).status, 200);

  await own.removeAll();
  // Every request carries the chat's images, so a lost file must not end every later run.
  assert.deepEqual(await own.modelImage(one), { note: 'This image is no longer available.' });
});

test('an upload goes when it is removed, a week after it came, and oldest first when they take too much', async () => {
  await using server = await testServer();
  const base = server.url('/');
  const { uploads, db } = server.services();
  const add = async () => {
    const id = crypto.randomUUID();
    assert.equal((await upload(base, id, realPng(4, 4))).status, 201);

    return id;
  };
  const isThere = async (id: string) => (await waiting(base, id)).status === 200;

  const removed = await add();
  for (let time = 0; time < 2; time++) assert.equal((await waiting(base, removed, { method: 'DELETE' })).status, 204);
  assert.equal(await isThere(removed), false);

  const old = await add();
  // oxlint-disable-next-line tests/no-wall-clock -- sweeps relative to the upload's real creation timestamp.
  uploads.sweep(Date.now() + 6 * DAY_MS);
  assert.equal(await isThere(old), true);
  // oxlint-disable-next-line tests/no-wall-clock -- sweeps past the 7-day retention window from real creation time.
  uploads.sweep(Date.now() + 8 * DAY_MS);
  assert.equal(await isThere(old), false);

  const [first, second] = [await add(), await add()];
  const sized = (bytes: number) =>
    JSON.stringify({ ...uploads.get(first), original: { mediaType: 'image/png', bytes } });
  const row = db.sql.query('INSERT OR REPLACE INTO uploads (id, record, created_at) VALUES (?, ?, ?)');
  const large = sized(50_000_000);
  // Beside what comes after them there is room for one of the first two.
  for (let at = 3; at < 42; at++) row.run(crypto.randomUUID(), large, at);
  const middling = sized(40_000_000);
  row.run(first, middling, 1);
  row.run(second, middling, 2);
  const third = await add();
  assert.deepEqual([await isThere(first), await isThere(second), await isThere(third)], [false, true, true]);
  assert.equal((await uploadsIn(server)).length, 4, 'a picture and its model copy for each of the two');
});

test('a start deletes what a crash left of an upload, and keeps the others', async () => {
  await using server = await testServer();
  const [kept, left] = [crypto.randomUUID(), crypto.randomUUID()];
  assert.equal((await upload(server.url('/'), kept, realPng(4, 4))).status, 201);
  const folder = join(server.dataDir, 'uploads');
  for (const name of [`${left}.original`, `${left}.partial`, `${kept}.partial`])
    await writeFile(join(folder, name), 'left over');

  await server.restart();
  assert.deepEqual((await uploadsIn(server)).toSorted(), [`${kept}.model`, `${kept}.original`]);
  assert.ok(new Uploads(server.services().db, server.dataDir).get(kept));
});
