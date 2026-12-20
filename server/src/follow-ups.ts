/**
 * Path: server/src/follow-ups.ts
 * Used by: server/src/sessions/{conversations,thread}.ts, server/src/tools/{questions,secret-requests}.ts.
 * Purpose: Requests a person decides later (questions, secret requests): their records in Thread storage, the list clients see, and the delivery of each outcome to the agent as one message.
 */

import { FOLLOW_UP_LIMIT, type FollowUpOrigin, SubmitMessageRequest } from '@cloud-swe/protocol';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { z } from 'zod';

import { logFault } from './errors.ts';
import { deterministicUuid } from './ids.ts';
import { type KvDeleter, type KvLister, type KvReader, type KvWriter, listParsed, readParsed } from './storage.ts';

export type FollowUpHost = {
  storage: KvReader & KvWriter & KvLister;
  // Whether the session admitted the message. Admission is idempotent on the operation ID.
  deliver: (request: SubmitMessageRequest, followUp: FollowUpOrigin) => Promise<boolean>;
  // Makes sure the durable delivery job will retry whatever a decision leaves undelivered.
  armDelivery: () => Promise<void>;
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

// Work on a Thread's requests that is under way right now: a decision being carried out (a secret being saved) or an
// outcome being delivered. Kept in memory, because none of it is still running after a restart.
const working = new WeakMap<FollowUpHost['storage'], number>();

/** Runs `work`, counted as under way on the Thread that owns `storage` until it settles. */
export async function tracked<T>(storage: FollowUpHost['storage'], work: () => Promise<T>): Promise<T> {
  working.set(storage, (working.get(storage) ?? 0) + 1);

  try {
    return await work();
  } finally {
    working.set(storage, (working.get(storage) ?? 1) - 1);
  }
}

/** Whether a request is being decided or its outcome delivered, so the session is not idle. */
export const requestsWorking = (storage: FollowUpHost['storage']) => (working.get(storage) ?? 0) > 0;

/** The message an item's current state owes the agent. `key` names that outcome, so admitting it twice is harmless. */
type Outcome = { key: string; mode: SubmitMessageRequest['mode']; text: string; followUp: FollowUpOrigin };

// This many of the newest items that are no longer open stay visible, so clients can render outcomes.
export const RECENT = 20;

/**
 * A person can take days to decide, so the tool that files a request returns at once and the outcome arrives later as a
 * message. A refused delivery stays owed, and the Thread's delivery job retries it.
 */
export function followUps<
  Stored extends { delivered: boolean; afterEntry: number },
  Input,
  Item extends { id: string; state: string; createdAt: string },
>(kind: {
  prefix: string;
  schema: z.ZodType<Stored, Input>;
  item: (stored: Stored) => Item;
  /** Still waiting on the person. Open items always show. */
  isOpen: (item: Item) => boolean;
  outcome: (item: Item) => Outcome | undefined;
}) {
  const read = (storage: KvReader, id: string) => readParsed(storage, kind.prefix + id, kind.schema);

  /** Returns the record as stored. */
  const write = async (storage: KvWriter, record: Input | Stored): Promise<Stored> => {
    const stored = kind.schema.parse(record);
    await storage.put(kind.prefix + kind.item(stored).id, stored);

    return stored;
  };

  const list = async (storage: KvLister) =>
    (await listParsed(storage, kind.prefix, kind.schema)).toSorted((a, b) =>
      kind.item(a).createdAt.localeCompare(kind.item(b).createdAt),
    );

  const owed = (stored: Stored) => (stored.delivered ? undefined : kind.outcome(kind.item(stored)));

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
        outcome.followUp,
      )
      .catch((error) => {
        if (error instanceof Error) logFault('Follow-up delivery failed', error);

        return false;
      });

    if (!admitted) return stored;

    // A decision may have moved the record on while the message was admitted; that outcome is delivered on its own.
    const latest = await read(host.storage, item.id);

    if (!latest || JSON.stringify(kind.item(latest)) !== JSON.stringify(item)) return latest ?? stored;
    const next = { ...latest, delivered: true };
    await write(host.storage, next);

    return next;
  }

  const deliver = (host: FollowUpHost, stored: Stored) => tracked(host.storage, () => send(host, stored));

  /**
   * What a rewind before entry `before` does to the items filed in the part it cuts: one still pending is removed; a
   * decided one stays, and an outcome it still owes is never sent.
   */
  async function dropCut(storage: KvLister & KvWriter & KvDeleter, before: number): Promise<void> {
    for (const stored of await list(storage)) {
      if (stored.afterEntry < before) continue;
      const item = kind.item(stored);

      if (item.state === 'pending') await storage.delete(kind.prefix + item.id);
      else if (!stored.delivered) await write(storage, { ...stored, delivered: true });
    }
  }

  return {
    read,
    write,
    deliver,
    dropCut,

    async openCount(storage: KvLister): Promise<number> {
      return (await list(storage)).filter((stored) => kind.isOpen(kind.item(stored))).length;
    },

    /**
     * Open items plus the newest ones that are no longer open, oldest first, never more than `FOLLOW_UP_LIMIT`: tool
     * calls filed in parallel can pass the tools' open cap, and a longer list would fail the session's schema.
     */
    async visible(storage: KvLister): Promise<Item[]> {
      const all = (await list(storage)).map(kind.item);
      const open = all.filter((item) => kind.isOpen(item)).slice(0, FOLLOW_UP_LIMIT);
      const room = Math.min(RECENT, FOLLOW_UP_LIMIT - open.length);
      const closed = room > 0 ? all.filter((item) => !kind.isOpen(item)).slice(-room) : [];

      return all.filter((item) => open.includes(item) || closed.includes(item));
    },

    /** Delivers every outcome still owed. Returns whether any remains. */
    async deliverAll(host: FollowUpHost): Promise<boolean> {
      let remaining = false;

      for (const stored of await list(host.storage)) {
        if (owed(stored) && !(await deliver(host, stored)).delivered) remaining = true;
      }

      return remaining;
    },
  };
}
