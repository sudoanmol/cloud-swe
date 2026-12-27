import { EntryId, HISTORY_PAGE_LIMIT, type SessionEvent } from '@cloud-swe/protocol';
import { Cause, Effect, Queue, Stream } from 'effect';

import { callKey, type Entry, isResult } from '../harness/entries.ts';
import { logFault } from '../lib/errors.ts';
import { rowId } from '../lib/ids.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
import type { ConversationState } from './transcript.ts';

// Streaming text stays live at roughly this rate; bursts of changes inside one window share a frame.
const FRAME_WINDOW = '100 millis';

// The states of a sandbox that change without a heartbeat to say so.
const CHANGING: ReadonlySet<WorkspaceState> = new Set(['starting', 'waiting', 'unreachable']);

/** Where a stream reads from. `read` asks nothing outside the session; `workspace` may ask the sandbox's provider. */
export type EventSource = {
  read: (workspace: WorkspaceState) => ConversationState;
  workspace: () => Promise<WorkspaceState>;
  /** Whether something waits until the sandbox server has room for the sandbox. */
  waitsForRoom: () => boolean;
  /** Calls the listener on every change, until the function it returns is called. */
  subscribe: (listener: () => void) => () => void;
  /** Aborted when the session's work stops, which ends its streams. */
  closed: AbortSignal;
};

/** What one connection has sent its client: all the state it keeps between frames. */
export type Sent = {
  /** The newest committed entry the client holds, which the last SSE `id:` named. */
  newest: number | undefined;
  /** The oldest entry of the client's committed tail. A changed entry older than it is only in history pages. */
  floor: number;
  /** The session and live layer last sent, as JSON. */
  session: string;
  live: string;
  /** The remote outcomes the client's entries were projected with, by call. */
  remote: ReadonlyMap<string, string>;
  /** A resumed connection's first frame, which starts with the session. */
  resuming: boolean;
};

/**
 * The committed entries a client holding everything up to `newest` lacks, in transcript order, or undefined when one
 * `entries` event can't bring it there.
 */
function missing(entries: readonly Entry[], newest: number | undefined) {
  if (newest === undefined) return entries.length > HISTORY_PAGE_LIMIT ? undefined : entries;

  if (!entries.some(({ id }) => id === newest)) return undefined;
  const fresh = entries.filter(({ id }) => id > newest);

  return fresh.length > HISTORY_PAGE_LIMIT ? undefined : fresh;
}

/** The oldest entry a client with this view's bounded tail holds; when it holds none, the next one to commit. */
function floorOf(entries: readonly Entry[], newest: number | undefined) {
  const [oldest] = entries.slice(-HISTORY_PAGE_LIMIT);

  return oldest?.id ?? (newest ?? 0) + 1;
}

/** The calls whose remote outcome differs between two frames. */
function changedCalls(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>) {
  return new Set([...before.keys(), ...after.keys()].filter((call) => before.get(call) !== after.get(call)));
}

/** One SSE event. `newest` sets `id:`; null sets it empty, which tells an EventSource it holds no entry. */
const encode = (event: SessionEvent, newest?: number | null) =>
  `event: ${event.kind}\n${newest === undefined ? '' : `id: ${newest ?? ''}\n`}data: ${JSON.stringify(event)}\n\n`;

/** A snapshot for a connection that holds nothing usable: the start without a cursor, and every reset. */
function snapshot(state: ConversationState) {
  const newest = state.entries.at(-1)?.id;

  const sent: Sent = {
    newest,
    floor: floorOf(state.entries, newest),
    session: JSON.stringify(state.session),
    live: JSON.stringify(state.live),
    remote: state.remote,
    resuming: false,
  };

  return { sent, frame: encode({ kind: 'snapshot', snapshot: state.snapshot() }, newest ?? null) };
}

/** A resumed connection: the client holds everything up to `after`, and nothing this connection sent. */
export const resumed = (state: ConversationState, after: number): Sent => ({
  newest: after,
  floor: floorOf(state.entries, after),
  session: '',
  live: '',
  remote: new Map(),
  resuming: true,
});

/**
 * The events that bring a client from `sent` to `state`, or a snapshot when they can't. They come as `entries`, `live`,
 * `session`, so a run never shows as ended before its last entry, except that a resume starts with `session`, as the
 * contract says. A heartbeat always sends the session. A committed tool entry follows its remote command's outcome, so one
 * whose outcome changed since `sent` is sent again with its ID; no other committed entry is sent twice.
 */
export function step(sent: Sent | undefined, state: ConversationState, heartbeat: boolean) {
  const fresh = sent && missing(state.entries, sent.newest);

  if (!sent || !fresh) return snapshot(state);
  const calls = changedCalls(sent.remote, state.remote);
  const { floor, newest: held } = sent;

  const changed = state.entries.filter(
    (entry) =>
      held !== undefined && isResult(entry) && calls.has(callKey(entry.call)) && entry.id >= floor && entry.id <= held,
  );

  if (changed.length + fresh.length > HISTORY_PAGE_LIMIT) return snapshot(state);
  const events: string[] = [];
  const session = JSON.stringify(state.session);
  const live = JSON.stringify(state.live);
  const newest = fresh.at(-1)?.id ?? held;

  const sessionEvent =
    heartbeat || session !== sent.session ? [encode({ kind: 'session', session: state.session })] : [];

  if (changed.length + fresh.length > 0) {
    const after = held === undefined ? null : EntryId.parse(String(held));

    events.push(encode({ kind: 'entries', after, entries: state.project([...changed, ...fresh]) }, newest));
  }

  if (live !== sent.live) events.push(encode({ kind: 'live', live: state.live }));

  const frame = sent.resuming ? [...sessionEvent, ...events] : [...events, ...sessionEvent];

  return { sent: { newest, floor, session, live, remote: state.remote, resuming: false }, frame: frame.join('') };
}

/** The stream starts with a snapshot, or resumes after the entry `after` names, then sends what each frame changed. */
export function events(source: EventSource, after: string | undefined, heartbeatMs: number): Response {
  const encoder = new TextEncoder();

  // A sliding buffer of one keeps the newest signal.
  const changes = Stream.callback<'change'>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const end = () => void Queue.endUnsafe(queue);
          if (source.closed.aborted) end();
          source.closed.addEventListener('abort', end);
          const unsubscribe = source.subscribe(() => void Queue.offerUnsafe(queue, 'change'));

          return () => {
            unsubscribe();
            source.closed.removeEventListener('abort', end);
          };
        }),
        (release) => Effect.sync(release),
      ),
    { bufferSize: 1, strategy: 'sliding' },
  );

  // A heartbeat is a `session` event, and the only time the stream looks up the state of a sandbox it knows is there.
  // The first tick is immediate, so the first frame is one.
  const beats = Stream.tick(`${heartbeatMs} millis`).pipe(Stream.map(() => 'heartbeat' as const));
  let resume = after === undefined ? undefined : rowId(after);
  let sent: Sent | undefined;
  let workspace: WorkspaceState = 'unreachable';

  // groupedWithin flushes after the first signal of a window, so it never starves under continuous streaming
  // (unlike debounce), never drops the final signal, and never delays it past one window. Each frame reads the
  // newest state and diffs it against what the connection sent, so a slow client gets the newest state, not a queue.
  const stream = Stream.merge(changes, beats, { haltStrategy: 'left' }).pipe(
    Stream.groupedWithin(Number.MAX_SAFE_INTEGER, FRAME_WINDOW),
    Stream.mapEffect((signals) =>
      Effect.promise(async () => {
        const heartbeat = !sent || signals.includes('heartbeat');

        // One that is starting, or that could not be made and may be tried again, is looked up on every frame, so a
        // client sees it ready without waiting for the heartbeat. The provider's own `unreachable` is a cached answer. So
        // is one that waits for room, or did until now.
        if (heartbeat || CHANGING.has(workspace) || source.waitsForRoom()) workspace = await source.workspace();
        const state = source.read(workspace);

        if (resume !== undefined) sent = resumed(state, resume);
        resume = undefined;
        const next = step(sent, state, heartbeat);
        sent = next.sent;

        return encoder.encode(next.frame);
      }),
    ),
    Stream.filter((frame) => frame.byteLength > 0),
    Stream.tapCause((cause) =>
      Effect.sync(() => {
        if (!Cause.hasInterruptsOnly(cause)) logFault('Session event stream failed', Cause.squash(cause));
      }),
    ),
    // Ended rather than failed: Bun prints a failed body's whole error. The client connects again either way.
    Stream.catchCause(() => Stream.empty),
  );

  return new Response(Stream.toReadableStream(stream), {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  });
}
