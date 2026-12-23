import { type ApiErrorCode, FOLLOW_UP_LIMIT, SubmitMessageRequest } from '@cloud-swe/protocol';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { z } from 'zod';

import { failure, logFault, type Result, success } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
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

// Outcomes being delivered right now, by session. Kept in memory, because none of it is still running after a restart.
const delivering = new WeakMap<SessionStore, number>();

/** Whether a request's outcome is being delivered, so the session is not idle. */
export const requestsWorking = (store: SessionStore) => (delivering.get(store) ?? 0) > 0;

// This many of the newest decided items stay visible, so clients can render outcomes.
export const RECENT = 20;

type Item = { id: string; state: string };

/**
 * An item as filed. `delivered` says that its outcome reached message admission, or is never to be sent. A rewind before
 * entry B removes the items with `afterEntry >= B`, which were filed in the part it cuts.
 */
const Filed = z.object({ delivered: z.boolean(), afterEntry: z.int().nonnegative() });

type Filed<I> = z.infer<typeof Filed> & { item: I };

/** Still waiting on the person. Open items always show. */
const isOpen = ({ item }: Filed<Item>) => item.state === 'pending';

const owed = (filed: Filed<Item>) => !filed.delivered && !isOpen(filed);

/**
 * A person can take days to decide, so the tool that files a request returns at once and the outcome arrives later as a
 * message. A refused delivery stays owed, and the session's delivery job retries it.
 */
export function followUps<I extends Item>(kind: {
  /** The table's name for them. */
  name: 'question' | 'secret';
  /** The item's key in the stored record. */
  field: string;
  schema: z.ZodType<I>;
  /** Names a decided item's message, so admitting it twice is harmless. */
  outcome: string;
  message: (item: I) => string;
  notFound: ApiErrorCode;
}) {
  const Stored = Filed.loose().transform(({ [kind.field]: item, ...filed }) => ({
    ...Filed.parse(filed),
    item: kind.schema.parse(item),
  }));

  const read = (store: SessionStore, id: string): Filed<I> | undefined =>
    store.db.record(
      Stored,
      'SELECT record FROM follow_ups WHERE session_id = ? AND kind = ? AND id = ?',
      store.id,
      kind.name,
      id,
    );

  function write(store: SessionStore, filed: Filed<I>): Filed<I> {
    const { item, ...rest } = filed;

    store.db.sql
      .query(
        `INSERT INTO follow_ups (session_id, kind, id, record, owed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, id) DO UPDATE SET record = excluded.record, owed = excluded.owed`,
      )
      .run(store.id, kind.name, item.id, JSON.stringify({ ...rest, [kind.field]: item }), owed(filed));

    return filed;
  }

  /** Oldest first. */
  const list = (store: SessionStore): Filed<I>[] =>
    store.db.records(
      Stored,
      'SELECT record FROM follow_ups WHERE session_id = ? AND kind = ? ORDER BY seq',
      store.id,
      kind.name,
    );

  /** Sends a decided item's outcome, unless it was sent. Returns whether it is still owed. */
  async function deliver({ store, deliver: admit }: FollowUpHost, filed: Filed<I>): Promise<boolean> {
    if (!owed(filed)) return false;
    delivering.set(store, (delivering.get(store) ?? 0) + 1);

    try {
      const request = SubmitMessageRequest.parse({
        operationId: deterministicUuid(`${kind.outcome}:${filed.item.id}`),
        // Reaches an agent that is still working at its next tool boundary, and starts a run if it has stopped.
        mode: 'steer',
        text: kind.message(filed.item),
      });

      if (!(await admit(request))) return true;
      write(store, { ...filed, delivered: true });

      return false;
    } catch (error) {
      logFault('Follow-up delivery failed', error);

      return true;
    } finally {
      delivering.set(store, (delivering.get(store) ?? 1) - 1);
    }
  }

  return {
    has: (store: SessionStore, id: string) => read(store, id) !== undefined,

    file: (store: SessionStore, item: I, afterEntry: number) => write(store, { delivered: false, afterEntry, item }),

    /**
     * The first decision wins and is saved before delivery. A refused delivery is left to the delivery job, so the
     * outcome reaches the agent once the session can admit it, without any client retrying.
     */
    async decide(host: FollowUpHost, id: string, decision: (item: I) => Result<I>): Promise<Result<I>> {
      let filed = read(host.store, id);

      if (!filed) return failure(kind.notFound);

      if (isOpen(filed)) {
        const decided = decision(filed.item);

        if (!decided.ok) return decided;
        filed = write(host.store, { ...filed, item: decided.value });
        host.armDelivery();
        host.changed();
      }

      await deliver(host, filed);

      return success(filed.item);
    },

    /**
     * What a rewind before entry `before` does to the items filed in the part it cuts: one still pending is removed; a
     * decided one stays, and an outcome it still owes is never sent. Called inside the rewind's transaction.
     */
    dropCut: (store: SessionStore, before: number) => {
      for (const filed of list(store)) {
        if (filed.afterEntry < before) continue;

        if (isOpen(filed))
          store.db.sql.query('DELETE FROM follow_ups WHERE session_id = ? AND id = ?').run(store.id, filed.item.id);
        else if (!filed.delivered) write(store, { ...filed, delivered: true });
      }
    },

    openCount: (store: SessionStore): number => list(store).filter(isOpen).length,

    /**
     * Open items plus the newest decided ones, oldest first, never more than `FOLLOW_UP_LIMIT`: tool calls filed in
     * parallel can pass the tools' open cap, and a longer list would fail the session's schema.
     */
    visible: (store: SessionStore): I[] => {
      const all = list(store);
      const open = all.filter(isOpen).slice(0, FOLLOW_UP_LIMIT);
      const room = Math.min(RECENT, FOLLOW_UP_LIMIT - open.length);
      const decided = room > 0 ? all.filter((filed) => !isOpen(filed)).slice(-room) : [];

      return all.filter((filed) => open.includes(filed) || decided.includes(filed)).map(({ item }) => item);
    },

    /** Delivers every outcome still owed. Returns whether any remains. */
    deliverAll: async (host: FollowUpHost): Promise<boolean> => {
      let remaining = false;

      for (const filed of list(host.store)) if (await deliver(host, filed)) remaining = true;

      return remaining;
    },
  };
}
