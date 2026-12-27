import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { type Entry, SessionEvent, type Snapshot } from '@cloud-swe/protocol';

/** What a client holds: its view of the conversation, and the last SSE `id:` it saw (null when it holds no entry). */
export type Held = { snapshot: Snapshot | undefined; lastId: string | null };

/** One event as it arrived: its `id:` line, if it had one, and the state it left the client with. */
type Received = { event: SessionEvent; id: string | undefined; state: Snapshot };

/**
 * The client's rules, which the Swift app follows too. Entries replace the entry with the same ID or are appended; `after`
 * must equal the last `id:` seen, or the client has missed entries.
 */
function apply(state: Snapshot | undefined, event: SessionEvent, lastId: string | null): Snapshot {
  if (event.kind === 'snapshot') return structuredClone(event.snapshot);
  assert.ok(state, `a ${event.kind} event arrived before any snapshot`);

  switch (event.kind) {
    case 'session':
      return { ...state, session: event.session };
    case 'live':
      return { ...state, live: event.live };
    case 'entries': {
      assert.equal(event.after, lastId, 'entries.after is the last id: this connection sent');
      const entries: Entry[] = [...state.history.entries];

      for (const entry of event.entries) {
        const index = entries.findIndex((held) => held.id === entry.id);

        if (index >= 0) entries[index] = entry;
        else entries.push(entry);
      }

      return { ...state, history: { ...state.history, entries } };
    }
  }
}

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

/** The conversation as it is now: what a new connection to its events begins with. */
export async function readSnapshot(events: Response): Promise<Snapshot> {
  assert.equal(events.status, 200, events.ok ? '' : await events.clone().text());
  assert.ok(events.body);
  let text = '';

  // Leaving the loop closes the connection.
  for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (text.includes('\n\n')) break;
  }

  const event = SessionEvent.parse(JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? ''));
  assert.ok(event.kind === 'snapshot', `the first event is ${event.kind}`);

  return event.snapshot;
}

/** Reads a conversation's events for up to `timeoutMs`. A resumed client passes what it held from its last connection. */
export async function sessionEvents(
  url: URL,
  headers: Record<string, string>,
  held: Held = { snapshot: undefined, lastId: null },
  timeoutMs = 40_000,
) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type') ?? '', /text\/event-stream/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let { snapshot: state, lastId } = held;
  const received: Received[] = [];

  /** The next event, applied to what the client holds. */
  const read = async (): Promise<Received> => {
    for (;;) {
      const boundary = buffered.indexOf('\n\n');

      if (boundary >= 0) {
        const lines = buffered.slice(0, boundary).split('\n');
        buffered = buffered.slice(boundary + 2);
        const data = lines.find((line) => line.startsWith('data: '));

        if (!data) continue;
        const event = SessionEvent.parse(JSON.parse(data.slice(6)));
        assert.equal(
          lines.find((line) => line.startsWith('event:')),
          `event: ${event.kind}`,
        );
        const id = lines.find((line) => line.startsWith('id:'))?.replace(/^id: ?/, '');
        state = apply(state, event, lastId);

        if (id !== undefined) lastId = id === '' ? null : id;
        const arrived = { event, id, state };
        received.push(arrived);

        return arrived;
      }

      const chunk = await reader.read();
      assert.equal(chunk.done, false, 'SSE closed before the expected event');
      buffered += decoder.decode(chunk.value, { stream: true });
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

    if (remaining <= 0) throw new Error(`SSE stream did not send ${waitingFor} in time`);
    const timer = new AbortController();

    try {
      return await Promise.race([
        take(),
        sleep(remaining, undefined, { signal: timer.signal }).then((): never => {
          throw new Error(`SSE stream did not send ${waitingFor} in time`);
        }),
      ]);
    } finally {
      timer.abort();
    }
  };

  /** Reads events until the client's state matches, failing after `limitMs` so a missing push never hides behind a heartbeat. */
  const until = async (matches: (snapshot: Snapshot) => boolean, limitMs = 10_000) => {
    const deadline = Date.now() + limitMs;

    for (;;) {
      const { state } = await readBefore(deadline, `a match within ${limitMs} ms`);

      if (matches(state)) return state;
    }
  };

  /**
   * Reads events until the client's state matches, while `reached` waits, by its own deadline, for the server to get
   * there. The limit counts from when it has, so slow work under load is never taken for a missing push. A heartbeat
   * can fall inside that limit and hide a push the server forgot, so set `SSE_HEARTBEAT_MS` longer than the test.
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
    held: (): Held => ({ snapshot: state, lastId }),
    close: () => reader.cancel(),
  };
}
