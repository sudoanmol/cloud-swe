import { afterEach, beforeEach, jest, test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Attachment } from '@cloud-swe/protocol/attachments';

import { isLongPaste, plainName, textFile } from '../src/composer/file.ts';

/** What the browser has and Bun hasn't. Each test uses a chat of its own, as the module keeps its drafts. */
const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
const kept = new Map<string, string>();
const storage = {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => kept.set(key, value),
  removeItem: (key: string) => kept.delete(key),
};
Object.assign(globalThis, { window: page, document: page, localStorage: storage });

/** The browser's request for an upload, with the test as the server. */
class FakeRequest extends EventTarget {
  static made: FakeRequest[] = [];
  readonly upload = new EventTarget();
  status = 0;
  responseText = '';
  address = '';
  isOver = false;
  body: Blob | undefined;

  open(_method: string, address: string) {
    this.address = address;
  }

  setRequestHeader() {}

  send(body: Blob) {
    this.body = body;
    FakeRequest.made.push(this);
  }

  abort() {
    if (!this.isOver) this.end(0);
  }

  get id() {
    return /attachments\/([^?]+)/.exec(this.address)?.[1] ?? '';
  }

  get name() {
    return new URL(this.address, 'http://server').searchParams.get('name') ?? '';
  }

  moved(loaded: number, total: number) {
    this.upload.dispatchEvent(Object.assign(new Event('progress'), { loaded, total }));
  }

  end(status: number, answer: object = {}) {
    this.isOver = true;
    this.status = status;
    this.responseText = JSON.stringify(answer);
    this.dispatchEvent(new Event('loadend'));
  }

  store(kind: Attachment['kind'] = 'file') {
    const { id, name } = this;
    this.end(201, { id, name, kind, mediaType: 'text/plain', bytes: this.body?.size ?? 0 });
  }
}

const realFetch = globalThis.fetch;
const realRequest = globalThis.XMLHttpRequest;
const asked: string[] = [];
let answer: (path: string) => Response = () => new Response(null, { status: 204 });
globalThis.XMLHttpRequest = FakeRequest as unknown as typeof XMLHttpRequest;

const { readDraft, writeDraft } = await import('../src/composer/draft.ts');
const { attach, checkKept, remove, retry } = await import('../src/composer/uploads.ts');

const fileOf = (name: string, size = 10, type = 'text/plain') => new File(['x'.repeat(size)], name, { type });
const filesOf = (chat: string) => readDraft(chat).files;
const statesOf = (chat: string) => filesOf(chat).map(({ upload }) => upload.kind);
const open = () => FakeRequest.made.filter(({ isOver }) => !isOver);

/** Lets everything that waits for no timer happen. */
async function settle() {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve();
}

async function pass(ms: number) {
  jest.advanceTimersByTime(ms);
  await settle();
}

let chats = 0;
let chat = '';

beforeEach(() => {
  jest.useFakeTimers();
  chat = `chat-${++chats}`;
  FakeRequest.made = [];
  asked.length = 0;
  answer = () => new Response(null, { status: 204 });
  globalThis.fetch = ((path: string, { method }: RequestInit) => {
    asked.push(`${method} ${path}`);

    return Promise.resolve(answer(path));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  for (const file of filesOf(chat)) remove(chat, file);
  jest.useRealTimers();
  globalThis.fetch = realFetch;
});

process.on('exit', () => {
  globalThis.XMLHttpRequest = realRequest;
});

test('files go three at a time, in order, and the draft knows how far each is', async () => {
  assert.deepEqual(
    attach(
      chat,
      ['a', 'b', 'c', 'd'].map((name) => fileOf(name)),
    ),
    [],
  );
  await settle();
  assert.deepEqual(
    open().map(({ name }) => name),
    ['a', 'b', 'c'],
  );
  open()[1]?.moved(1, 4);
  assert.deepEqual(filesOf(chat)[1]?.upload, { kind: 'busy', percent: 25 });
  open()[1]?.store();
  await settle();
  assert.deepEqual(statesOf(chat), ['busy', 'ready', 'busy', 'busy']);
  assert.deepEqual(
    open().map(({ name }) => name),
    ['a', 'c', 'd'],
  );
});

test('an upload that breaks or stands still goes again under the same ID, until it is given up', async () => {
  attach(chat, [fileOf('a')]);
  await settle();
  const first = open()[0] ?? assert.fail();
  first.end(0);
  await settle();
  assert.deepEqual(statesOf(chat), ['busy']);
  await pass(1000);
  const second = open()[0] ?? assert.fail('not sent again');
  assert.equal(second.id, first.id);

  // It moves, slowly, and then no more.
  for (let moved = 1; moved < 4; moved++) {
    await pass(20_000);
    second.moved(moved, 10);
  }
  assert.equal(second.isOver, false);
  await pass(30_000);
  assert.equal(second.isOver, true);

  for (let attempt = 3; attempt <= 6; attempt++) {
    await pass(16_000);
    open()[0]?.end(503);
    await settle();
  }
  assert.equal(FakeRequest.made.length, 6);
  assert.partialDeepStrictEqual(filesOf(chat)[0]?.upload, { kind: 'failed', canRetry: true });
  await pass(600_000);
  assert.equal(open().length, 0);

  retry(first.id);
  await settle();
  assert.equal(open()[0]?.id, first.id);
  open()[0]?.store();
  await settle();
  assert.deepEqual(statesOf(chat), ['ready']);
});

test('once the network is back nothing waits any longer', async () => {
  attach(chat, [fileOf('a')]);
  await settle();
  open()[0]?.end(0);
  await settle();
  page.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(open().length, 1);
});

test('the no of the server is final, and lets the next file go', async () => {
  attach(
    chat,
    ['a', 'b', 'c', 'd'].map((name) => fileOf(name)),
  );
  await settle();
  open()[0]?.end(413, { error: { code: 'attachment_too_large', message: 'Too large.' } });
  await settle();
  assert.deepEqual(filesOf(chat)[0]?.upload, { kind: 'failed', message: 'Too large.', canRetry: false });
  assert.equal(open().at(-1)?.name, 'd');
});

test('a file that changed since it was picked is not sent again', async () => {
  const file = fileOf('a');
  file.slice = () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) as unknown as Blob;
  attach(chat, [file]);
  await settle();
  open()[0]?.end(0);
  await settle();
  assert.partialDeepStrictEqual(filesOf(chat)[0]?.upload, { kind: 'failed', canRetry: false });
});

test('a removed file stops on its way, leaves the server, and never comes back', async () => {
  attach(chat, [fileOf('a')]);
  await settle();
  const [file] = filesOf(chat);
  const [request] = open();
  assert.ok(file && request);
  remove(chat, file);
  await settle();
  assert.equal(request.isOver, true);
  assert.deepEqual(asked, [`DELETE /v1/attachments/${file.id}`]);
  await pass(60_000);
  assert.deepEqual(filesOf(chat), []);
  assert.equal(open().length, 0);
});

test('what is too much is turned away with a reason, and the rest is taken', () => {
  const large = Object.defineProperty(fileOf('film.mov'), 'size', { value: 50 * 1024 * 1024 + 1 });
  const many = Array.from({ length: 21 }, (_, at) => fileOf(`${at}`));
  const problems = attach(chat, [large, fileOf('empty.txt', 0), ...many]);
  assert.equal(filesOf(chat).length, 20);
  assert.deepEqual(problems, ['A message takes 20 files at most.', 'Over 50 MB: film.mov', 'Nothing in it: empty.txt']);
  assert.equal(attach(chat, [fileOf('more')]).length, 1);
  assert.equal(filesOf(chat).length, 20);
});

test('a draft keeps its files without any text, and asks whether the server still has them', async () => {
  attach(chat, [fileOf('a'), fileOf('b')]);
  await settle();
  open()[0]?.store('image');
  await settle();
  writeDraft(chat, { text: '' });
  const [a, b] = filesOf(chat);
  assert.ok(a && b);

  // The same browser, opened again.
  const later = `${chat}-later`;
  kept.set(`draft-files:${later}`, kept.get(`draft-files:${chat}`) ?? '');
  answer = (path) =>
    path.endsWith(a.id)
      ? Response.json({ id: a.id, name: 'a', kind: 'image', mediaType: 'image/png', bytes: 10 })
      : Response.json({ error: { code: 'attachment_not_found', message: 'Gone.' } }, { status: 404 });
  assert.deepEqual(statesOf(later), ['busy', 'busy']);
  checkKept(later);
  checkKept(later);
  await settle();
  // The other tab's upload is still under way, and is not this one's to finish.
  assert.equal(asked.filter((line) => line.startsWith('GET')).length, 1);
  assert.equal(filesOf(later)[0]?.upload.kind, 'ready');
  assert.equal(filesOf(later)[0]?.picture, `/v1/attachments/${a.id}/image`);
});

test('a file that the server does not have is marked, until it has', async () => {
  const id = crypto.randomUUID();
  kept.set(`draft-files:${chat}`, JSON.stringify([{ id, name: 'a', kind: 'file', mediaType: 'text/plain', bytes: 1 }]));
  answer = () => Response.json({ error: { code: 'attachment_not_found', message: 'Gone.' } }, { status: 404 });
  checkKept(chat);
  await settle();
  assert.partialDeepStrictEqual(filesOf(chat)[0]?.upload, { kind: 'failed', canRetry: false });

  // Another tab was still uploading it.
  answer = () => Response.json({ id, name: 'a', kind: 'file', mediaType: 'text/plain', bytes: 1 });
  page.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(filesOf(chat)[0]?.upload.kind, 'ready');
});

test('what the browser kept can be spoilt, and the draft still opens', () => {
  kept.set(`draft-files:${chat}`, '[{"id":');
  assert.deepEqual(filesOf(chat), []);
});

test('a name is made one that the server takes', () => {
  assert.equal(plainName('notes/2026\\a\u0000.txt'), 'notes_2026_a_.txt');
  assert.equal(plainName('a\uD800b'), 'a\uFFFDb');
  assert.equal(plainName(''), 'file');
  const long = plainName(`${'😀'.repeat(200)}.jpeg`);
  assert.ok(long.length <= 255 && long.endsWith('.jpeg') && long.isWellFormed());
});

test('a long paste becomes a file with a name of its own', async () => {
  assert.equal(isLongPaste('x'.repeat(32 * 1024 - 1), 100), false);
  assert.equal(isLongPaste('é'.repeat(16 * 1024), 100), true);
  assert.equal(isLongPaste('short', 64_001), true);
  const file = textFile('words', ['pasted-text.txt', 'pasted-text-2.txt']);
  assert.equal(file.name, 'pasted-text-3.txt');
  assert.equal(await file.text(), 'words');
});
