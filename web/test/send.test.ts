import { afterAll, afterEach, beforeEach, jest, test } from 'bun:test';
import assert from 'node:assert/strict';

import { kept, page, settle } from './browser.ts';

type Body = { operationId: string; text?: string; runId?: string; mode?: string };
type Asked = { path: string; body: Body };

const ACCEPTED_AT = '2027-01-01T00:00:00.000Z';
const taken = () => Response.json({ acceptedAt: ACCEPTED_AT });
const refused = (code: string, status = 409) => Response.json({ error: { code, message: `No: ${code}` } }, { status });
const made = (id: string, title: string | null = null) =>
  Response.json({ session: { id, title, activeConversationId: 'c' } });
const restored = (...texts: string[]) =>
  Response.json({ restoredMessages: texts.map((text) => ({ text, attachments: [] })) });

/** All the ways in which a request ends without the server's word on it. */
const SILENCES = [
  () => Promise.reject(new TypeError('Failed to fetch')),
  () => Promise.resolve(new Response('<h1>Bad gateway</h1>', { status: 502 })),
  () => Promise.resolve(new Response('{"operationId":"', { status: 200 })),
  () => Promise.resolve(refused('unauthorized', 401)),
  // It may have failed after the work was done.
  () => Promise.resolve(refused('internal_error', 500)),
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
  answer = () => refused('model_unavailable', 503);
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

test('a stop that the server can’t confirm yet is asked for until it can, and then brings back what waited', async () => {
  answer = () => refused('cancel_unconfirmed', 503);
  const stopped = stopRun(run());
  say('Do this instead');
  for (let attempt = 0; attempt < 8; attempt++) await pass(30_000);
  // The server would refuse a message as long as it isn't through with the stop.
  assert.deepEqual(new Set(asked.map(({ path }) => path.split('/').at(-1))), new Set(['cancel']));
  answer = ({ path }) => (path.endsWith('/cancel') ? restored('one') : taken());
  await pass(30_000);
  await stopped;
  await settle();
  assert.equal(new Set(asked.slice(0, -1).map(({ body }) => body.operationId)).size, 1);
  assert.equal(asked.at(-1)?.body.text, 'Do this instead');
  assert.equal(readDraft(chat).text, 'one');
});

test('a message that the server fails at each time comes back, and holds up none after it', async () => {
  answer = ({ body }) => (body.text === 'Bad' ? refused('internal_error', 500) : taken());
  say('Bad');
  say('Good');
  await settle();
  for (let attempt = 0; attempt < 8; attempt++) await pass(30_000);
  assert.deepEqual(
    asked.map(({ body }) => body.text),
    ['Bad', 'Bad', 'Bad', 'Bad', 'Bad', 'Good'],
  );
  assert.equal(readDraft(chat).text, 'Bad');
});

test('a stop that the server fails at each time says so, and the next press asks the same again', async () => {
  answer = ({ path }) => (path.endsWith('/cancel') ? refused('internal_error', 500) : taken());
  const stopped = assert.rejects(stopRun(run()), /No: internal_error/);
  say('And then this');
  for (let attempt = 0; attempt < 8; attempt++) await pass(30_000);
  await stopped;
  await settle();
  assert.deepEqual(
    asked.map(({ body }) => body.text),
    [undefined, undefined, undefined, undefined, undefined, 'And then this'],
  );
  // It may have withdrawn something.
  assert.equal(errandsIn().length, 2);
  answer = () => restored('one');
  await stopRun(run());
  assert.equal(asked.at(-1)?.body.operationId, asked[0]?.body.operationId);
  assert.equal(readDraft(chat).text, 'one');
});

test('of two presses about a message that waits, the last one decides what becomes of it', async () => {
  for (const [first, last, becomes] of [
    [sendNow, stopRun, { sent: [], draft: 'Delete it' }],
    [stopRun, sendNow, { sent: ['Delete it'], draft: '' }],
  ] as const) {
    asked.length = 0;
    writeDraft(chat, { text: '' });
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    const pressed = first(run());
    await settle();
    answer = ({ path }) => (path.endsWith('/cancel') ? restored('Delete it') : taken());
    await Promise.all([pressed, last(run())]);
    await settle();
    assert.deepEqual(
      asked.flatMap(({ body: { text } }) => text ?? []),
      becomes.sent,
    );
    assert.equal(readDraft(chat).text, becomes.draft);
  }
});

test('a second press while a stop has no answer asks at once, and what waited comes back once', async () => {
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  const first = stopRun(run());
  await settle();
  answer = () => restored('one');
  await Promise.all([first, stopRun(run())]);
  assert.equal(asked.length, 2);
  assert.equal(readDraft(chat).text, 'one');
});

test('what is sent after a stop waits for its answer, also behind what the stop sends on', async () => {
  let isUp = false;
  answer = ({ path }) => {
    if (!isUp) return Promise.reject(new TypeError('Failed to fetch'));

    return path.endsWith('/cancel') ? restored('now') : taken();
  };
  const sent = sendNow(run());
  say('Do this instead');
  await pass(5_000);
  assert.deepEqual(new Set(asked.map(({ path }) => path.split('/').at(-1))), new Set(['cancel']));
  isUp = true;
  await pass(30_000);
  await sent;
  await settle();
  assert.deepEqual(
    asked.slice(-3).map(({ body }) => body.text),
    [undefined, 'now', 'Do this instead'],
  );
});

test('a browser that has room for a message only once keeps it until the server has it', async () => {
  const most = Object.entries(kept).reduce((sum, [key, text]) => sum + key.length + String(text).length, 0) + 600;
  const setItem = kept.setItem.bind(kept);

  const full = jest.spyOn(kept, 'setItem').mockImplementation((key, value) => {
    const others = Object.entries(kept).filter(([name, text]) => name !== key && typeof text === 'string');
    const size = others.reduce((sum, [name, text]) => sum + name.length + String(text).length, 0);
    if (size + key.length + value.length > most) throw new DOMException('Full', 'QuotaExceededError');
    setItem(key, value);
  });

  const long = 'x'.repeat(350);
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  say(long);
  await settle();
  assert.ok(errandsIn().some((key) => kept.getItem(key)?.includes(long)));
  answer = () => refused('model_unavailable', 503);
  await pass(30_000);
  assert.equal(kept.getItem(`draft:${chat}`), long);
  full.mockRestore();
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
  answer = ({ path }) => (path.endsWith('/sessions') ? made(chat) : taken());
  assert.equal(await start('Go on'), chat);
  assert.equal(asked.length, 5);
  assert.equal(new Set(asked.slice(0, 4).map(({ body }) => body.operationId)).size, 1);
  assert.equal(asked[4]?.body.text, 'Go on');
  assert.equal(readDraft(NEW).text, '');

  await start('Another');
  assert.notEqual(asked[5]?.body.operationId, asked[0]?.body.operationId);
});

test('a chat whose start got no answer is left alone once somebody used or deleted it', async () => {
  for (const [how, found] of [
    ['used', () => made(`${chat} found`, 'Something else')],
    ['written in', () => made(`${chat} found`)],
    ['deleted', () => refused('session_not_found', 404)],
  ] as const) {
    asked.length = 0;
    writeDraft(`${chat} found`, { text: how === 'written in' ? 'Half a' : '' });
    writeDraft(NEW, { text: 'Go' });
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    const lost = assert.rejects(startChat(readDraft(NEW), {}), /can’t be reached/);
    await settle();
    for (let attempt = 0; attempt < 3; attempt++) await pass(30_000);
    await lost;

    const first = asked[0]?.body.operationId;
    answer = ({ path, body }) => {
      if (!path.endsWith('/sessions')) return taken();

      return body.operationId === first ? found() : made(`${chat} ${how}`);
    };
    assert.equal(await startChat(readDraft(NEW), {}), `${chat} ${how}`);
    assert.equal(readDraft(`${chat} found`).text, how === 'written in' ? 'Half a' : '');
    await settle();
  }
});

test('what is written and attached while a chat starts goes along into it', async () => {
  const startWith = async (meanwhile: string) => {
    const id = `${chat} ${meanwhile}`;
    answer = ({ path }) => (path.endsWith('/sessions') ? made(id) : taken());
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
