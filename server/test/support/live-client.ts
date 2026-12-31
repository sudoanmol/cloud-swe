import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { ConversationId, type SessionEvent, SessionId, type Snapshot } from '@cloud-swe/protocol';
import { applyConversation, resumeAfter } from '@cloud-swe/protocol/apply';
import { LiveFrame, type LiveRequest, type LiveTopic } from '@cloud-swe/protocol/live';

/** One event as it arrived, and the state it left the client with. */
type Received = { event: SessionEvent; state: Snapshot };

/**
 * Whether a client's state matches the server's snapshot. The client keeps every entry it was sent, while a snapshot
 * holds the newest page, so the client's newest entries are compared. Its cursor to older pages is the one its own
 * snapshot gave, before its own first entry, so that field is not compared.
 */
export const sameState = (held: Snapshot | undefined, server: Snapshot) =>
  held !== undefined &&
  isDeepStrictEqual(
    { ...held, history: { entries: held.history.entries.slice(-server.history.entries.length), nextCursor: null } },
    { ...server, history: { ...server.history, nextCursor: null } },
  );

/** A client's connection. Frames are read in order, each once. */
export async function liveSocket(base: string, headers: Record<string, string>) {
  const socket = new WebSocket(new URL('/v1/live', base.replace(/^http/, 'ws')), { headers });
  const frames: LiveFrame[] = [];
  let closed: number | undefined;
  let wake = Promise.withResolvers<void>();

  const stir = () => {
    wake.resolve();
    wake = Promise.withResolvers();
  };

  socket.addEventListener('message', ({ data }) => {
    frames.push(LiveFrame.parse(JSON.parse(String(data))));
    stir();
  });
  socket.addEventListener('close', ({ code }) => {
    closed = code;
    stir();
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('The socket did not open')), { once: true });
  });

  return {
    ask: (request: LiveRequest) => socket.send(JSON.stringify(request)),
    /** For what no client may send. */
    say: (text: string) => socket.send(text),
    follow: (topic: LiveTopic, id = 1) =>
      socket.send(JSON.stringify({ kind: 'follow', id, topic } satisfies LiveRequest)),
    /** The next frame, or an error once the connection has ended. */
    async read(): Promise<LiveFrame> {
      for (;;) {
        const frame = frames.shift();
        if (frame) return frame;
        assert.equal(closed, undefined, `The socket closed with ${closed} before the expected frame`);
        await wake.promise;
      }
    },
    /** The code it is closed with. */
    async closed(): Promise<number> {
      while (closed === undefined) await wake.promise;

      return closed;
    },
    close: () => socket.close(),
  };
}

/** A conversation by the IDs in its routes. */
export const conversationTopic = (sessionId: string, conversationId: string, held?: Snapshot): LiveTopic => ({
  kind: 'conversation',
  sessionId: SessionId.parse(sessionId),
  conversationId: ConversationId.parse(conversationId),
  after: resumeAfter(held),
});

/** The conversation as it is now: what a client that follows it anew begins with. */
export async function readSnapshot(base: string, headers: Record<string, string>, topic: LiveTopic): Promise<Snapshot> {
  const socket = await liveSocket(base, headers);

  try {
    socket.follow(topic);
    const frame = await socket.read();
    const event = frame.kind === 'conversation' ? frame.events[0] : undefined;
    assert.ok(event?.kind === 'snapshot', JSON.stringify(frame).slice(0, 500));

    return event.snapshot;
  } finally {
    socket.close();
  }
}

/** Follows a conversation. A client that comes back passes what it held. */
export async function followConversation(
  base: string,
  headers: Record<string, string>,
  topic: LiveTopic,
  held?: Snapshot,
) {
  const socket = await liveSocket(base, headers);
  socket.follow(topic);
  let state = held;
  const events: SessionEvent[] = [];
  const received: Received[] = [];

  /** The next event, applied to what the client holds. */
  const read = async (): Promise<Received> => {
    for (;;) {
      const event = events.shift();

      if (event) {
        state = applyConversation(state, event);
        assert.ok(state, `the ${event.kind} event does not follow from what the client holds`);
        const arrived = { event, state };
        received.push(arrived);

        return arrived;
      }

      const frame = await socket.read();
      assert.ok(frame.kind === 'conversation', JSON.stringify(frame));
      events.push(...frame.events);
    }
  };

  /** The client's state after the next event. */
  const next = async () => (await take()).state;

  // One read at a time: a wait that stops waiting leaves its read pending, and the next wait takes it over.
  let reading: Promise<Received> | undefined;
  const take = () => (reading ??= read().finally(() => (reading = undefined)));

  /** The next event, failing once `deadline` (a `Date.now()` time) passes, so a wait never outlasts its test's bound. */
  const readBefore = async (deadline: number, waitingFor = 'the next event'): Promise<Received> => {
    const remaining = deadline - Date.now();

    if (remaining <= 0) throw new Error(`The socket did not send ${waitingFor} in time`);
    const timer = new AbortController();

    try {
      return await Promise.race([
        take(),
        sleep(remaining, undefined, { signal: timer.signal }).then((): never => {
          throw new Error(`The socket did not send ${waitingFor} in time`);
        }),
      ]);
    } finally {
      timer.abort();
    }
  };

  /** Reads events until the client's state matches, failing after `limitMs` so a missing push never hides behind the next check. */
  const until = async (matches: (snapshot: Snapshot) => boolean, limitMs = 10_000) => {
    const deadline = Date.now() + limitMs;

    for (;;) {
      const { state } = await readBefore(deadline, `a match within ${limitMs} ms`);

      if (matches(state)) return state;
    }
  };

  /**
   * Reads events until the client's state matches, while `reached` waits, by its own deadline, for the server to get
   * there. The limit counts from when it has, so slow work under load is never taken for a missing push. A check
   * can fall inside that limit and hide a push the server forgot, so set `LIVE_CHECK_MS` longer than the test.
   */
  const untilReached = async (
    matches: (snapshot: Snapshot) => boolean,
    reached: Promise<unknown>,
    limitMs = 10_000,
  ) => {
    // Settles either way, so a server wait that fails after the stream matched is never an unhandled rejection.
    const there = reached.then(
      () => ({ failed: false as const }),
      (cause: unknown) => ({ failed: true as const, cause }),
    );

    for (;;) {
      const arrived = await Promise.race([take(), there]);

      if (!('failed' in arrived)) {
        if (matches(arrived.state)) return arrived.state;
        continue;
      }

      if (arrived.failed) throw arrived.cause;
      break;
    }

    // The read the server's answer overtook may already have brought the match.
    return state !== undefined && matches(state) ? state : until(matches, limitMs);
  };

  /** Reads events until the client's state equals the server's own snapshot, failing after `limitMs`. */
  const converge = async (server: () => Promise<Snapshot>, limitMs = 10_000) => {
    const deadline = Date.now() + limitMs;

    for (;;) {
      const expected = await server();

      if (sameState(state, expected)) return expected;
      await readBefore(deadline, `the server's snapshot within ${limitMs} ms`);
    }
  };

  return {
    read,
    next,
    readBefore,
    until,
    untilReached,
    converge,
    received,
    held: () => state,
    close: () => socket.close(),
  };
}

export type ConversationStream = Awaited<ReturnType<typeof followConversation>>;
