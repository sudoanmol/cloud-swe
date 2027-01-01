import { afterAll, afterEach, beforeEach, jest, test } from 'bun:test';
import assert from 'node:assert/strict';

import { kept, page, settle } from './browser.ts';

type Body = { operationId: string; text?: string; runId?: string; mode?: string };
type Asked = { path: string; body: Body };

const ACCEPTED_AT = '2027-01-01T00:00:00.000Z';
const taken = () => Response.json({ acceptedAt: ACCEPTED_AT });
const refused = (code: string) => Response.json({ error: { code, message: `No: ${code}` } }, { status: 409 });
const restored = (...texts: string[]) =>
  Response.json({ restoredMessages: texts.map((text) => ({ text, attachments: [] })) });

/** All the ways in which a request ends without the server's word on it. */
const SILENCES = [
  () => Promise.reject(new TypeError('Failed to fetch')),
  () => Promise.resolve(new Response('<h1>Bad gateway</h1>', { status: 502 })),
  () => Promise.resolve(new Response('{"operationId":"', { status: 200 })),
  () => Promise.resolve(Response.json({ error: { code: 'unauthorized', message: 'Sign in.' } }, { status: 401 })),
];

const realFetch = globalThis.fetch;
const asked: Asked[] = [];
let answer: (request: Asked) => Response | Promise<Response> = taken;

jest.useFakeTimers();
globalThis.fetch = (async (path: string, { body }: RequestInit) => {
  const request = { path, body: JSON.parse(String(body)) };
  asked.push(request);

  return await answer(request);
}) as unknown as typeof fetch;

const errandsIn = () => Object.keys(kept).filter((key) => key.startsWith('errand:'));
const leave = (errand: { operationId: string }) => kept.setItem(`errand:${errand.operationId}`, JSON.stringify(errand));
const place = { chat: 'left', conversation: 'c' };

// What a visit before this one got no answer to.
leave({ kind: 'message', operationId: 'second', at: 2, ...place, mode: 'steer', text: 'two', files: [] } as never);
leave({ kind: 'message', operationId: 'first', at: 1, ...place, mode: 'start', text: 'one', files: [] } as never);
leave({ kind: 'cancel', operationId: 'stop', at: 3, ...place, runId: 'run' } as never);
leave({ kind: 'cancel', operationId: 'now', at: 4, ...place, chat: 'other', runId: 'run', steerAs: 'again' } as never);
kept.setItem('errand:spoilt', '{"kind":');
answer = ({ path }) => (path.endsWith('/cancel') ? restored('three') : taken());

const { NEW, readDraft, writeDraft } = await import('../src/composer/draft.ts');
const { sendDraft, sendNow, startChat, stopRun } = await import('../src/composer/send.ts');
await settle();
const early = asked.splice(0);

async function pass(ms: number) {
  jest.advanceTimersByTime(ms);
  await settle();
}

// Other tests share the modules, and so the drafts.
let chats = 0;
let chat = '';
const write = (text: string) => writeDraft(chat, { text, files: [] });
const say = (text: string) => {
  write(text);
  sendDraft({ chat, conversation: 'c' }, 'start');
};
const run = () => ({ chat, conversation: 'c', runId: 'run' }) as unknown as Parameters<typeof stopRun>[0];

beforeEach(() => {
  chat = `sending-${++chats}`;
  asked.length = 0;
  answer = taken;
});

afterEach(() => assert.deepEqual(errandsIn(), ['errand:spoilt']));

afterAll(() => {
  jest.useRealTimers();
  globalThis.fetch = realFetch;
});

test('what an earlier visit got no answer to is asked again, in order and under the same IDs', () => {
  const inChat = early.filter(({ path }) => path.includes('/left/'));
  assert.deepEqual(
    inChat.filter(({ path }) => path.endsWith('/messages')).map(({ body }) => [body.operationId, body.text]),
    [
      ['first', 'one'],
      ['second', 'two'],
    ],
  );
  assert.deepEqual(readDraft('left').text, 'three');
  const inOther = early.filter(({ path }) => path.includes('/other/'));
  assert.deepEqual(
    inOther.map(({ body }) => body),
    [
      { operationId: 'now', runId: 'run' },
      { operationId: 'again', mode: 'steer', text: 'three' },
    ],
  );
  assert.equal(readDraft('other').text, '');
});

test('a message without an answer is sent until there is one, as the same message, and never comes back', async () => {
  const silences = [...SILENCES];
  answer = () => silences.shift()?.() ?? taken();
  say('Deploy it once');
  await settle();

  for (let attempt = 1; attempt <= SILENCES.length; attempt++) {
    assert.equal(asked.length, attempt);
    assert.equal(readDraft(chat).text, '');
    // The next visit has it if this one ends here.
    assert.equal(errandsIn().length, 2);
    await pass(30_000);
  }

  assert.equal(asked.length, SILENCES.length + 1);
  assert.equal(new Set(asked.map(({ body }) => JSON.stringify(body))).size, 1);
  await pass(600_000);
  assert.equal(asked.length, SILENCES.length + 1);
});

test('once the network is back, or the page is shown again, nobody waits for the next attempt', async () => {
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  say('Hello');
  await settle();
  page.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(asked.length, 2);
  answer = taken;
  page.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(asked.length, 3);
});

test('a refused message comes back in front of what was written since', async () => {
  answer = () => refused('model_unavailable');
  say('First');
  write('and more');
  await settle();
  assert.equal(readDraft(chat).text, 'First\n\nand more');
  assert.equal(kept.getItem(`draft:${chat}`), 'First\n\nand more');
});

test('messages arrive in the order they were sent, also when the first one takes long', async () => {
  let isUp = false;
  answer = () => (isUp ? taken() : Promise.reject(new TypeError('Failed to fetch')));
  say('one');
  say('two');
  await pass(10_000);
  assert.deepEqual(new Set(asked.map(({ body }) => body.text)), new Set(['one']));
  isUp = true;
  await pass(30_000);
  assert.deepEqual(
    asked.slice(-2).map(({ body }) => body.text),
    ['one', 'two'],
  );
});

test('a stop whose answer was lost still brings back what waited, once', async () => {
  const silences = [...SILENCES];
  answer = () => silences.shift()?.() ?? restored('one', 'two');
  const stopped = stopRun(run());
  await settle();
  for (let attempt = 0; attempt < SILENCES.length; attempt++) await pass(30_000);
  await stopped;
  assert.equal(new Set(asked.map(({ body }) => body.operationId)).size, 1);
  assert.equal(readDraft(chat).text, 'one\n\ntwo');
});

test('a stop that the server refuses says so, and is not kept', async () => {
  answer = () => refused('run_not_active');
  await assert.rejects(stopRun(run()), /No: run_not_active/);
  assert.equal(asked.length, 1);
});

test('a message that waited goes into the work, unless it had its turn meanwhile', async () => {
  answer = ({ path }) => (path.endsWith('/cancel') ? restored('now') : taken());
  await sendNow(run());
  await settle();
  assert.deepEqual(
    asked.map(({ body }) => body.text),
    [undefined, 'now'],
  );
  asked.length = 0;
  answer = () => restored();
  await sendNow(run());
  await settle();
  assert.equal(asked.length, 1);
  assert.equal(readDraft(chat).text, '');
});

test('a chat whose start got no answer is asked for again under the same ID, also with other words in it', async () => {
  const start = async (text: string) => {
    writeDraft(NEW, { text });
    const starting = startChat(readDraft(NEW), { environment: 'payments' }).catch((error: Error) => error.message);
    await settle();
    for (let attempt = 0; attempt < 3; attempt++) await pass(30_000);

    return starting;
  };
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.match(await start('Go'), /can’t be reached/);
  assert.equal(readDraft(NEW).text, 'Go');
  answer = ({ path }) =>
    path.endsWith('/sessions') ? Response.json({ session: { id: chat, activeConversationId: 'c' } }) : taken();
  assert.equal(await start('Go on'), chat);
  assert.equal(asked.length, 5);
  assert.equal(new Set(asked.slice(0, 4).map(({ body }) => body.operationId)).size, 1);
  assert.equal(asked[4]?.body.text, 'Go on');
  assert.equal(readDraft(NEW).text, '');

  await start('Another');
  assert.notEqual(asked[5]?.body.operationId, asked[0]?.body.operationId);
});

test('what is written and attached while a chat starts goes along into it', async () => {
  const startWith = async (meanwhile: string) => {
    const id = `${chat} ${meanwhile}`;
    answer = ({ path }) =>
      path.endsWith('/sessions') ? Response.json({ session: { id, activeConversationId: 'c' } }) : taken();
    writeDraft(NEW, { text: 'First words' });
    const starting = startChat(readDraft(NEW), {});
    writeDraft(NEW, { text: meanwhile });
    await starting;
    assert.deepEqual(readDraft(NEW), { text: '', files: [] });

    return readDraft(id).text;
  };
  assert.equal(await startWith('First words'), '');
  assert.equal(await startWith('First words and more'), 'and more');
  assert.equal(await startWith('Other words'), 'Other words');
  await settle();
  assert.deepEqual(
    asked.flatMap(({ body: { text } }) => text ?? []),
    ['First words', 'First words', 'First words'],
  );
});
