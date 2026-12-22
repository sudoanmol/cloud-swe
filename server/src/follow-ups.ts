/**
 * Path: server/src/follow-ups.ts
 * Used by: server/src/sessions/{controller,conversations}.ts, server/src/tools/{questions,secret-requests}.ts.
 * Purpose: Requests a person decides later (questions, secret requests): their records, the list clients see, and the delivery of each outcome to the agent as one message.
 */

import { FOLLOW_UP_LIMIT, SubmitMessageRequest } from '@cloud-swe/protocol';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { z } from 'zod';

import { decode } from './db/state.ts';
import { logFault } from './errors.ts';
import { deterministicUuid } from './ids.ts';
import type { SessionStore } from './session-store.ts';

export type FollowUpHost = {
  store: SessionStore;
  // Whether the session admitted the message. Admission is idempotent on the operation ID.
  deliver: (request: SubmitMessageRequest) => Promise<boolean>;
  // Makes sure the delivery job will retry whatever a decision leaves undelivered.
  armDelivery: () => void;
  // Tells connected clients the session's requests changed; Pi doesn't publish them.
  changed: () => void;
};

/**
 * A filed request's `afterEntry`: the ID of the newest entry of the calling tool's conversation, its parent's included
 * (0 when it has none). A read-only commit writes nothing.
 */
export async function newestEntry(api: Pick<ToolExecutionApi, 'commit' | 'conversationId'>, context: Context) {
  const page = await api.commit(
    (tx) => tx.scanEntries({ conversationId: api.conversationId, order: 'descending' }, 1),
    context,
  );

  return Number(page.items[0]?.id ?? 0);
}

// Work on a session's requests that is under way right now: a decision being carried out (a secret being saved) or an
// outcome being delivered. Kept in memory, because none of it is still running after a restart.
const working = new WeakMap<SessionStore, number>();

/** Runs `work`, counted as under way in the session until it settles. */
export async function tracked<T>(store: SessionStore, work: () => Promise<T>): Promise<T> {
  working.set(store, (working.get(store) ?? 0) + 1);

  try {
    return await work();
  } finally {
    working.set(store, (working.get(store) ?? 1) - 1);
  }
}

/** Whether a request is being decided or its outcome delivered, so the session is not idle. */
export const requestsWorking = (store: SessionStore) => (working.get(store) ?? 0) > 0;

/** The message an item's current state owes the agent. `key` names that outcome, so admitting it twice is harmless. */
type Outcome = { key: string; mode: SubmitMessageRequest['mode']; text: string };

/** Still waiting on the person. Open items always show. */
const isOpen = (item: { state: string }) => item.state === 'pending';

// This many of the newest items that are no longer open stay visible, so clients can render outcomes.
export const RECENT = 20;

/**
 * A person can take days to decide, so the tool that files a request returns at once and the outcome arrives later as a
 * message. A refused delivery stays owed, and the session's delivery job retries it.
 */
export function followUps<
  Stored extends { delivered: boolean; afterEntry: number },
  Input,
  Item extends { id: string; state: string },
>(kind: {
  /** The table's name for them. */
  name: 'question' | 'secret';
  schema: z.ZodType<Stored, Input>;
  item: (stored: Stored) => Item;
  /** Undefined while the item waits on the person. */
  outcome: (item: Item) => Outcome | undefined;
}) {
  const read = (store: SessionStore, id: string): Stored | undefined => {
    const row = store.db.sql
      .query<{ record: string }, [string, string, string]>(
        'SELECT record FROM follow_ups WHERE session_id = ? AND kind = ? AND id = ?',
      )
      .get(store.id, kind.name, id);

    return row ? decode(kind.schema, row.record) : undefined;
  };

  const owed = (stored: Stored) => (stored.delivered ? undefined : kind.outcome(kind.item(stored)));

  /** Returns the record as stored. */
  const write = (store: SessionStore, record: Input | Stored): Stored => {
    const stored = kind.schema.parse(record);

    store.db.sql
      .query(
        `INSERT INTO follow_ups (session_id, kind, id, record, owed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, id) DO UPDATE SET record = excluded.record, owed = excluded.owed`,
      )
      .run(store.id, kind.name, kind.item(stored).id, JSON.stringify(stored), owed(stored) !== undefined);

    return stored;
  };

  /** Oldest first. */
  const list = (store: SessionStore): Stored[] =>
    store.db.sql
      .query<{ record: string }, [string, string]>(
        'SELECT record FROM follow_ups WHERE session_id = ? AND kind = ? ORDER BY seq',
      )
      .all(store.id, kind.name)
      .map(({ record }) => decode(kind.schema, record));

  /** Sends the outcome the record owes, if any, and returns the record as it then stands. */
  async function send(host: FollowUpHost, stored: Stored): Promise<Stored> {
    const outcome = owed(stored);

    if (!outcome) return stored;
    // Parsed, so its keys are in the order a stored record reads back in.
    const item = kind.item(kind.schema.parse(stored));

    const admitted = await host
      .deliver(
        SubmitMessageRequest.parse({
          operationId: await deterministicUuid(outcome.key),
          mode: outcome.mode,
          text: outcome.text,
        }),
      )
      .catch((error) => {
        if (error instanceof Error) logFault('Follow-up delivery failed', error);

        return false;
      });

    if (!admitted) return stored;

    // A decision may have moved the record on while the message was admitted; that outcome is delivered on its own.
    const latest = read(host.store, item.id);

    if (!latest || JSON.stringify(kind.item(latest)) !== JSON.stringify(item)) return latest ?? stored;

    return write(host.store, { ...latest, delivered: true });
  }

  const deliver = (host: FollowUpHost, stored: Stored) => tracked(host.store, () => send(host, stored));

  /**
   * What a rewind before entry `before` does to the items filed in the part it cuts: one still pending is removed; a
   * decided one stays, and an outcome it still owes is never sent. Called inside the rewind's transaction.
   */
  function dropCut(store: SessionStore, before: number) {
    for (const stored of list(store)) {
      if (stored.afterEntry < before) continue;
      const item = kind.item(stored);

      if (isOpen(item))
        store.db.sql.query('DELETE FROM follow_ups WHERE session_id = ? AND id = ?').run(store.id, item.id);
      else if (!stored.delivered) write(store, { ...stored, delivered: true });
    }
  }

  return {
    read,
    write,
    deliver,
    dropCut,

    openCount: (store: SessionStore): number => list(store).filter((stored) => isOpen(kind.item(stored))).length,

    /**
     * Open items plus the newest ones that are no longer open, oldest first, never more than `FOLLOW_UP_LIMIT`: tool
     * calls filed in parallel can pass the tools' open cap, and a longer list would fail the session's schema.
     */
    visible(store: SessionStore): Item[] {
      const all = list(store).map(kind.item);
      const open = all.filter(isOpen).slice(0, FOLLOW_UP_LIMIT);
      const room = Math.min(RECENT, FOLLOW_UP_LIMIT - open.length);
      const closed = room > 0 ? all.filter((item) => !isOpen(item)).slice(-room) : [];

      return all.filter((item) => open.includes(item) || closed.includes(item));
    },

    /** Delivers every outcome still owed. Returns whether any remains. */
    async deliverAll(host: FollowUpHost): Promise<boolean> {
      let remaining = false;

      for (const stored of list(host.store)) {
        if (owed(stored) && !(await deliver(host, stored)).delivered) remaining = true;
      }

      return remaining;
    },
  };
}
