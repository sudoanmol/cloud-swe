import { EntryId, HISTORY_PAGE_LIMIT, type SessionEvent } from '@cloud-swe/protocol';
import { Effect, type Latch, Queue } from 'effect';

import { callKey, type Entry, isResult } from '../harness/entries.ts';
import { rowId } from '../lib/ids.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
import type { ConversationState } from './transcript.ts';

// The first change after a quiet time is sent at once, and those that follow within this time share a frame. Streaming text
// is live at this rate.
const FRAME_GAP = '100 millis';

// The states of a sandbox that a client is to see change at once.
const CHANGING: ReadonlySet<WorkspaceState> = new Set(['starting', 'waiting', 'stopped', 'unreachable']);

/** Where a client that follows a conversation is told from. `read` asks nothing outside the session; `workspace` may ask the sandbox's provider. */
export type ConversationSource = {
  read: (workspace: WorkspaceState) => ConversationState;
  workspace: () => Promise<WorkspaceState>;
  /** Whether something waits until the sandbox can start. */
  waitsForRoom: () => boolean;
  /** Calls the listener on every change, until the function it returns is called. */
  subscribe: (listener: () => void) => () => void;
  /** Aborted when the session's work stops, after which there is nothing to follow. */
  closed: AbortSignal;
};

/** What a client that follows a conversation has been sent: all that is kept between frames. */
export type Sent = {
  /** The newest committed entry the client holds. */
  newest: number | undefined;
  /** The oldest entry of the client's committed tail. A changed entry older than it is only in history pages. */
  floor: number;
  /** The session and live layer last sent, as JSON. */
  session: string;
  live: string;
  /** The remote outcomes the client's entries were projected with, by call. */
  remote: ReadonlyMap<string, string>;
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

/** A snapshot for a client that holds nothing usable: the start without a cursor, and every reset. */
function snapshot(state: ConversationState): { sent: Sent; events: SessionEvent[] } {
  const newest = state.entries.at(-1)?.id;

  const sent: Sent = {
    newest,
    floor: floorOf(state.entries, newest),
    session: JSON.stringify(state.session),
    live: JSON.stringify(state.live),
    remote: state.remote,
  };

  return { sent, events: [{ kind: 'snapshot', snapshot: state.snapshot() }] };
}

/** A client that comes back: it holds everything up to `after`, and nothing else is known of it. */
export const resumed = (state: ConversationState, after: number): Sent => ({
  newest: after,
  floor: floorOf(state.entries, after),
  session: '',
  live: '',
  remote: new Map(),
});

/**
 * The events that bring a client from `sent` to `state`, or a snapshot when they can't. A committed tool entry follows its
 * remote command's outcome, so one whose outcome changed since `sent` is sent again with its ID; no other committed entry
 * is sent twice.
 */
export function step(sent: Sent | undefined, state: ConversationState): { sent: Sent; events: SessionEvent[] } {
  const fresh = sent && missing(state.entries, sent.newest);

  if (!sent || !fresh) return snapshot(state);
  const calls = changedCalls(sent.remote, state.remote);
  const { floor, newest: held } = sent;

  const changed = state.entries.filter(
    (entry) =>
      held !== undefined && isResult(entry) && calls.has(callKey(entry.call)) && entry.id >= floor && entry.id <= held,
  );

  if (changed.length + fresh.length > HISTORY_PAGE_LIMIT) return snapshot(state);
  const events: SessionEvent[] = [];
  const session = JSON.stringify(state.session);
  const live = JSON.stringify(state.live);
  const newest = fresh.at(-1)?.id ?? held;

  if (changed.length + fresh.length > 0) {
    const after = held === undefined ? null : EntryId.parse(String(held));

    events.push({ kind: 'entries', after, entries: state.project([...changed, ...fresh]) });
  }

  if (live !== sent.live) events.push({ kind: 'live', live: state.live });
  if (session !== sent.session) events.push({ kind: 'session', session: state.session });

  return { sent: { newest, floor, session, live, remote: state.remote }, events };
}

/**
 * Follows a conversation: each call returns what its client lacks by now. The first starts with a snapshot, or after the
 * entry `after` names. The sandbox's state is asked for once in `checkMs`: what else changes is known here.
 */
export function conversationFrames(source: ConversationSource, after: string | undefined, checkMs: number) {
  let resume = after === undefined ? undefined : rowId(after);
  let sent: Sent | undefined;
  let workspace: WorkspaceState = 'unreachable';
  let checkedAt = -Infinity;

  return async (): Promise<SessionEvent[]> => {
    // One that is starting, sleeps, waits for room or could not be made is looked up each time, so a client sees it ready
    // at once. What the provider says of it is a cached answer.
    if (Date.now() - checkedAt >= checkMs || CHANGING.has(workspace) || source.waitsForRoom()) {
      workspace = await source.workspace();
      checkedAt = Date.now();
    }

    const state = source.read(workspace);

    if (resume !== undefined) sent = resumed(state, resume);
    resume = undefined;
    const next = step(sent, state);
    sent = next.sent;

    return next.events;
  };
}

type Feed = {
  /** Calls the listener on every change, until the function it returns is called. */
  subscribe: (listener: () => void) => () => void;
  /** Sends what the client lacks. It reads the newest state each time, so a slow client gets that and not a queue. */
  send: () => Promise<void>;
  /** Open while the connection takes more. */
  ready: Latch.Latch;
  /** Sends again after this long without a change. */
  checkMs: number;
};

/** Sends once, then after every change, until it is interrupted. */
export const runFeed = ({ subscribe, send, ready, checkMs }: Feed): Effect.Effect<never> =>
  Effect.scoped(
    Effect.gen(function* () {
      // It keeps one signal: a change while a frame is made, or between two, brings one more frame.
      const changes = yield* Queue.sliding<'change'>(1);

      yield* Effect.acquireRelease(
        Effect.sync(() => subscribe(() => void Queue.offerUnsafe(changes, 'change'))),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      for (;;) {
        yield* ready.await;
        yield* Effect.promise(send);
        yield* Effect.sleep(FRAME_GAP);
        yield* Effect.raceFirst(Queue.take(changes), Effect.sleep(checkMs));
      }
    }),
  );
