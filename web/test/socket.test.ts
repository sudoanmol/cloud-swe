import { afterEach, beforeEach, jest, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import type { SessionSummary } from '@cloud-swe/protocol';
import type { LiveFrame, LiveRequest, LiveTopic } from '@cloud-swe/protocol/live';
import { QueryClient } from '@tanstack/react-query';

import { followSessions, sessionsQuery, settledQuery } from '../src/live/sessions.ts';
import { keepSignedIn, signedInQuery } from '../src/live/signed-in.ts';
import { LiveSocket } from '../src/live/socket.ts';

/** The browser's socket, with the test at its other end. */
class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static made: FakeSocket[] = [];
  readyState = 0;
  readonly asked: LiveRequest[] = [];

  constructor(readonly address: string) {
    super();
    FakeSocket.made.push(this);
  }

  send(text: string) {
    assert.equal(this.readyState, FakeSocket.OPEN, 'the browser throws for one that is not open');
    this.asked.push(JSON.parse(text));
  }

  /** A closed network never answers the browser's goodbye, so nothing is heard of it. */
  close() {
    this.readyState = 2;
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  tell(frame: LiveFrame) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }

  end(code: number) {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close', { code }));
  }
}

const realSocket = globalThis.WebSocket;
const sockets = () => FakeSocket.made;
const last = () => sockets().at(-1) ?? assert.fail('No connection was made');
const list: LiveTopic = { kind: 'sessions' };
/** Puts something in place of a global until the end of the test. */
function replaced(name: string, value: object): Disposable {
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });

  return {
    [Symbol.dispose]() {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    },
  };
}

const deaf = { opened() {}, signedIn() {}, reachable() {} };

beforeEach(() => {
  jest.useFakeTimers();
  FakeSocket.made = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.WebSocket = realSocket;
});

test('a new connection follows everything again, from where the client is by then', () => {
  let opened = 0;
  const live = new LiveSocket('ws://server/v1/live', { ...deaf, opened: () => opened++ });
  assert.equal(sockets().length, 0, 'it opens with the first thing followed');
  let topic: LiveTopic = list;
  const kinds: string[] = [];
  live.follow(
    () => topic,
    ({ kind }) => kinds.push(kind),
  );
  const stop = live.follow(
    () => list,
    () => kinds.push('of the other'),
  );
  last().open();
  assert.deepEqual(last().asked, [
    { kind: 'follow', id: 1, topic: list },
    { kind: 'follow', id: 2, topic: list },
  ]);
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'changes', changed: [], removed: [] } });
  stop();
  assert.deepEqual(last().asked.at(-1), { kind: 'unfollow', id: 2 });
  last().tell({ kind: 'sessions', id: 2, event: { kind: 'changes', changed: [], removed: [] } });
  assert.deepEqual(kinds, ['sessions']);

  topic = { kind: 'conversation', sessionId: 's', conversationId: 'c' } as unknown as LiveTopic;
  last().end(1006);
  jest.advanceTimersByTime(500);
  assert.equal(sockets().length, 2);
  last().open();
  assert.deepEqual(last().asked, [{ kind: 'follow', id: 1, topic }]);
  assert.equal(opened, 2);
});

test('attempts come ever more slowly, and at once when the page is shown', () => {
  // The shortest that each wait can be: half of its longest.
  using _shortest = spyOn(Math, 'random').mockReturnValue(0);
  const said: [number, boolean][] = [];
  const live = new LiveSocket('ws://server/v1/live', {
    ...deaf,
    reachable: (is) => said.push([sockets().length, is]),
  });
  live.follow(
    () => list,
    () => {},
  );

  for (const longest of [500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    const before = sockets().length;
    last().end(1006);
    jest.advanceTimersByTime(longest / 2 - 1);
    assert.equal(sockets().length, before);
    jest.advanceTimersByTime(1);
    assert.equal(sockets().length, before + 1);
  }

  last().end(1006);
  live.wake();
  assert.equal(sockets().length, 10);
  jest.advanceTimersByTime(4_999);
  assert.equal(sockets().length, 10, 'the wait before it is over');
  last().open();
  assert.deepEqual(said, [[4, false]], 'said once, after a few attempts');
  last().tell({ kind: 'pong' });
  last().tell({ kind: 'pong' });
  assert.deepEqual(said.at(-1), [10, true]);
  assert.equal(said.length, 2);
});

test('a connection that has died without a word is replaced', () => {
  const live = new LiveSocket('ws://server/v1/live', deaf);
  live.follow(
    () => list,
    () => assert.fail(),
  );
  last().open();
  jest.advanceTimersByTime(30_000);
  assert.deepEqual(last().asked.at(-1), { kind: 'ping' });
  last().tell({ kind: 'pong' });
  jest.advanceTimersByTime(29_999);
  assert.equal(last().asked.length, 2, 'an answer begins the silence anew');

  live.wake();
  assert.equal(last().asked.length, 3, 'a page that is shown again asks at once');
  jest.advanceTimersByTime(5_000 + 500);
  assert.equal(sockets().length, 2);
  jest.advanceTimersByTime(5_000 + 1_000);
  assert.equal(sockets().length, 3, 'nor does it wait for one that never opens');
});

test('nobody signed in: it says so, and stops until the page is shown again', () => {
  const said: boolean[] = [];
  const live = new LiveSocket('ws://server/v1/live', { ...deaf, signedIn: (is) => said.push(is) });
  live.follow(
    () => list,
    () => {},
  );
  last().open();
  assert.deepEqual(said, [], 'an open connection says nothing yet');
  last().end(4401);
  jest.advanceTimersByTime(3_600_000);
  assert.equal(sockets().length, 1);
  live.wake();
  assert.equal(sockets().length, 2);
  last().open();
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'changes', changed: [], removed: [] } });
  last().tell({ kind: 'pong' });
  last().end(1006);
  assert.deepEqual(said, [false, true], 'a lost connection is no answer');
});

test('who signs out leaves no chats behind, and the next visit knows', () => {
  const kept = new Map<string, string>();
  using _storage = replaced('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  });
  const client = new QueryClient();
  const tell = keepSignedIn(client);
  const isSignedIn = (of: QueryClient) => of.getQueryData(signedInQuery.queryKey);
  assert.equal(isSignedIn(client), undefined);
  tell(true);
  client.setQueryData(sessionsQuery.queryKey, { sessions: [], nextCursor: null, end: null });
  const next = new QueryClient();
  keepSignedIn(next);
  assert.equal(isSignedIn(next), true);

  tell(false);
  assert.equal(isSignedIn(client), false);
  assert.equal(client.getQueryData(sessionsQuery.queryKey), undefined);
  const last = new QueryClient();
  keepSignedIn(last);
  assert.equal(isSignedIn(last), undefined);
});

test('the list in the cache is the one the server sent', () => {
  const client = new QueryClient();
  followSessions(new LiveSocket('ws://server/v1/live', deaf), client);
  last().open();
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'changes', changed: [], removed: [] } });
  assert.equal(client.getQueryData(sessionsQuery.queryKey), undefined);
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'snapshot', sessions: [], nextCursor: null } });
  assert.deepEqual(client.getQueryData(sessionsQuery.queryKey), { sessions: [], nextCursor: null, end: null });
});

/** As much of a row as the list looks at. */
const rowOf = (id: string, more: object = {}) =>
  ({ id, updatedAt: '2026-12-31T00:00:00Z', settledAt: null, ...more }) as unknown as SessionSummary;

test('the list goes on to the oldest chat, and a page that a change overtook is read again', async () => {
  const pages: ((page: object) => void)[] = [];
  const asked: string[] = [];
  using _fetch = replaced('fetch', (path: string) => {
    asked.push(path);

    return new Promise((resolve) => pages.push((page) => resolve(Response.json(page))));
  });
  const client = new QueryClient();
  const ids = () => client.getQueryData(sessionsQuery.queryKey)?.sessions.map(({ id }) => id);
  const answer = async (page: object) => {
    pages.shift()?.(page);
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };
  followSessions(new LiveSocket('ws://server/v1/live', deaf), client);
  last().open();
  const nextCursor = 'after-c' as never;
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'snapshot', sessions: [rowOf('c')], nextCursor } });
  assert.deepEqual(asked, ['/v1/sessions?cursor=after-c&limit=100']);

  // The page was read before the change, so it may hold what is no longer true.
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'changes', changed: [rowOf('d')], removed: [] } });
  await answer({ sessions: [rowOf('b', { title: 'Old' })], nextCursor: 'after-b' });
  assert.equal(asked.length, 2);
  assert.equal(ids()?.includes('b' as never), false);
  await answer({ sessions: [rowOf('b')], nextCursor: 'after-b' });
  assert.equal(asked.at(-1), '/v1/sessions?cursor=after-b&limit=100');
  await answer({ sessions: [rowOf('a')], nextCursor: null });
  assert.equal(asked.length, 3);
  assert.deepEqual(ids()?.toSorted(), ['a', 'b', 'c', 'd']);
});

test('the settled chats are asked for again only when a change is about one of them', () => {
  const client = new QueryClient();
  const { queryKey } = settledQuery(null);
  const isOld = () => client.getQueryState(queryKey)?.isInvalidated;
  const hold = () =>
    client.setQueryData(queryKey, { pages: [{ sessions: [rowOf('s')], nextCursor: null }], pageParams: [null] });
  followSessions(new LiveSocket('ws://server/v1/live', deaf), client);
  last().open();
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'snapshot', sessions: [], nextCursor: null } });

  const after = (changed: SessionSummary[], removed: string[] = []) => {
    hold();
    last().tell({ kind: 'sessions', id: 1, event: { kind: 'changes', changed, removed } as never });

    return isOld();
  };

  assert.equal(after([rowOf('x')]), false);
  assert.equal(after([rowOf('x', { settledAt: '2026-12-31T00:00:00Z' })]), true, 'one more');
  assert.equal(after([rowOf('s')]), true, 'taken back out');
  assert.equal(after([], ['s']), true, 'deleted');
});
