import { afterEach, beforeEach, jest, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import type { LiveFrame, LiveRequest, LiveTopic } from '@cloud-swe/protocol/live';
import { QueryClient } from '@tanstack/react-query';

import { followSessions, sessionsQuery } from '../src/live/sessions.ts';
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
  const live = new LiveSocket('ws://server/v1/live', () => opened++);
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
  const live = new LiveSocket('ws://server/v1/live', () => {});
  live.follow(
    () => list,
    () => assert.fail(),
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
});

test('a connection that has died without a word is replaced', () => {
  const live = new LiveSocket('ws://server/v1/live', () => {});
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

test('nobody signed in: it stops until the page is shown again', () => {
  const live = new LiveSocket('ws://server/v1/live', () => {});
  live.follow(
    () => list,
    () => assert.fail(),
  );
  last().open();
  last().end(4401);
  jest.advanceTimersByTime(3_600_000);
  assert.equal(sockets().length, 1);
  live.wake();
  assert.equal(sockets().length, 2);
});

test('the list in the cache is the one the server sent', () => {
  const client = new QueryClient();
  followSessions(new LiveSocket('ws://server/v1/live', () => {}), client);
  last().open();
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'changes', changed: [], removed: [] } });
  assert.equal(client.getQueryData(sessionsQuery.queryKey), undefined);
  last().tell({ kind: 'sessions', id: 1, event: { kind: 'snapshot', sessions: [], nextCursor: null } });
  assert.deepEqual(client.getQueryData(sessionsQuery.queryKey), { sessions: [], nextCursor: null, end: null });
});
