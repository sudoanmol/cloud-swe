// How a client takes in what the live socket sends. Types only, so a client's bundle has no schema in it because of this.

import type { Entry, SessionEvent, SessionSummary, Snapshot } from './index.ts';
import type { SessionsEvent } from './live.ts';

type Position = Pick<SessionSummary, 'updatedAt' | 'id'>;

/** The rows a client holds of the main list, newest first, and where they end when the server has more. */
export type HeldSessions = {
  sessions: readonly SessionSummary[];
  nextCursor: string | null;
  /** The place the last page ended on. A row that changes further down than this isn't loaded yet. */
  end: Position | null;
};

const isLater = (row: Position, than: Position) =>
  row.updatedAt < than.updatedAt || (row.updatedAt === than.updatedAt && row.id < than.id);

/** The rows after an event, or undefined when there was no snapshot yet to change. */
export function applySessions(held: HeldSessions | undefined, event: SessionsEvent): HeldSessions | undefined {
  if (event.kind === 'snapshot') {
    const { sessions, nextCursor } = event;

    return { sessions, nextCursor, end: (nextCursor !== null && sessions.at(-1)) || null };
  }

  if (!held) return undefined;
  const { end } = held;
  const touched = new Set([...event.removed, ...event.changed.map(({ id }) => id)]);
  const shown = event.changed.filter((row) => row.archivedAt === null && !(end && isLater(row, end)));

  return {
    ...held,
    sessions: [...held.sessions.filter(({ id }) => !touched.has(id)), ...shown].sort((a, b) =>
      isLater(a, b) ? 1 : -1,
    ),
  };
}

/** Each entry in place of the one with its ID, or at the end. */
function withEntries(held: readonly Entry[], fresh: readonly Entry[]): Entry[] {
  const newer = new Map(fresh.map((entry) => [entry.id, entry]));
  const known = new Set(held.map(({ id }) => id));

  return [...held.map((entry) => newer.get(entry.id) ?? entry), ...fresh.filter(({ id }) => !known.has(id))];
}

/** A snapshot, below the older pages the client has already loaded when they still join on. */
function withOlder(held: Snapshot | undefined, snapshot: Snapshot): Snapshot {
  if (held?.conversationId !== snapshot.conversationId) return snapshot;
  const { entries } = held.history;
  const joins = entries.findIndex(({ id }) => id === snapshot.history.entries[0]?.id);

  if (joins <= 0) return snapshot;

  return {
    ...snapshot,
    history: {
      entries: [...entries.slice(0, joins), ...snapshot.history.entries],
      nextCursor: held.history.nextCursor,
    },
  };
}

/** The conversation after an event, or undefined when the client missed something and has to follow it anew. */
export function applyConversation(held: Snapshot | undefined, event: SessionEvent): Snapshot | undefined {
  if (event.kind === 'snapshot') return withOlder(held, event.snapshot);

  if (!held) return undefined;

  switch (event.kind) {
    case 'session':
      return { ...held, session: event.session };
    case 'live':
      return { ...held, live: event.live };
    case 'entries': {
      const { entries } = held.history;

      return event.after === (entries.at(-1)?.id ?? null)
        ? { ...held, history: { ...held.history, entries: withEntries(entries, event.entries) } }
        : undefined;
    }
  }
}

/**
 * What to follow a conversation after, given what the client holds. With an uncertain tool entry it takes a snapshot:
 * the server can't tell whether that one resolved while the client was away.
 */
export function resumeAfter(held: Snapshot | undefined) {
  const entries = held?.history.entries ?? [];
  const isOpen = entries.some((entry) => entry.kind === 'tool' && entry.outcome.kind === 'uncertain');

  return isOpen ? undefined : entries.at(-1)?.id;
}
