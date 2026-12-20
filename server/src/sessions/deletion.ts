/**
 * Path: server/src/sessions/deletion.ts
 * Used by: server/src/sessions/{catalog,thread}.ts.
 * Purpose: Deleting a session ARCHIVE_RETENTION_DAYS after it was archived: the Catalog alarm's steps (the Thread's claim, tombstone, Thread teardown, the R2 prefix, its sandboxes through the sweep, a second teardown), each retried until done, and the Thread's own claim and teardown.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { ARCHIVE_RETENTION_DAYS } from '@cloud-swe/protocol';
import type { StoredSessionDeletion, StoredSessionSummary } from '@cloud-swe/protocol/storage';
import type { PiHarness } from 'agents/harness/pi';
import type { Lifecycle } from 'agents/lifecycle';
import { z } from 'zod';

import { type Env, threadStub } from '../env.ts';
import { type ApiFailure, failure, logFault, type Result } from '../errors.ts';
import { readSession, removeSession } from '../thread-store.ts';
import {
  archivedRows,
  listDeletions,
  listWorkspaces,
  refile,
  tombstone,
  wakeBy,
  writeDeletion,
  writeWorkspace,
} from './catalog-store.ts';

const Settings = z.object({
  ARCHIVE_RETENTION_DAYS: z.coerce.number().positive().default(ARCHIVE_RETENTION_DAYS),
  // How often a failed step is tried again, and how long after the first teardown the second one runs.
  SESSION_DELETE_RETRY_SECONDS: z.coerce.number().positive().default(300),
});

function deletionSettings(env: Pick<Env, keyof z.input<typeof Settings>>) {
  const settings = Settings.parse(env);

  return {
    retentionMs: settings.ARCHIVE_RETENTION_DAYS * 86_400_000,
    retryMs: settings.SESSION_DELETE_RETRY_SECONDS * 1000,
  };
}

// The teardown waits this long for an active run to stop and Pi to close, as admission waits for open commands.
const STOP_WITHIN_MS = 10_000;

// The active conversation of a session its deletion claimed, kept until the teardown empties the Thread.
const CLAIMED_CONVERSATION = 'deletion-claimed-conversation';

type Teardown = { storage: DurableObjectStorage; harness: PiHarness; lifecycle: Lifecycle<Env> };

/** What the Thread says when the Catalog claims its session for deletion. */
type Claim = { state: 'due' } | { state: 'gone' } | { state: 'kept'; archivedAt: string | null };

/**
 * The Thread's half of starting a deletion, and its authority on whether to: the session row is removed only if the
 * session is still archived at or before `cutoff`. Under the admission gate, so a message is either admitted first,
 * which unarchives the session and keeps it, or refused after with 404. `gone` is a session already claimed, by a
 * deletion whose tombstone a crash kept from being written.
 */
export function claimDeletion(ctx: DurableObjectState, cutoff: string): Promise<Claim> {
  // Nothing in it may throw: a throw inside the gate resets the Thread. A row that no longer parses is kept.
  return ctx.blockConcurrencyWhile(() =>
    ctx.storage.transaction(async (tx): Promise<Claim> => {
      if ((await tx.get('session')) === undefined) return { state: 'gone' };
      const session = await readSession(tx).catch(() => undefined);
      const archivedAt = session?.archivedAt ?? null;

      if (!session || archivedAt === null || archivedAt > cutoff) return { state: 'kept', archivedAt };
      await removeSession(tx);
      // The teardown stops this conversation's run, and finds it here once the session row is gone.
      await tx.put(CLAIMED_CONVERSATION, session.runtime.conversationId);

      return { state: 'due' };
    }),
  );
}

/** A message admission that failed because a deletion claimed its session meanwhile is that session's 404. */
export const refusedIfGone =
  (ctx: DurableObjectState) =>
  async (error: Error): Promise<ApiFailure> => {
    if ((await ctx.storage.get('session')) === undefined) return failure('session_not_found');
    throw error;
  };

/**
 * Runs a message admission under the Thread's gate, which a deletion's claim also takes, so the claim never lands in
 * the middle of one. A session claimed before the gate opened has no row, and the message is refused with 404.
 */
export function whileHeld<T>(ctx: DurableObjectState, admission: () => Promise<Result<T>>): Promise<Result<T>> {
  return ctx.blockConcurrencyWhile(async () =>
    (await ctx.storage.get('session')) === undefined ? failure('session_not_found') : admission(),
  );
}

/**
 * Empties the Thread: the session row goes first, so every route answers 404 from then on. An active run is aborted
 * and Pi closed, waited on at most STOP_WITHIN_MS; then the alarm and all storage are deleted. Never `ctx.abort()`:
 * an object aborted after deleting its alarm is woken by it again (workerd#7788). Safe to repeat.
 */
export async function teardownThread({ storage, harness, lifecycle }: Teardown): Promise<void> {
  const session = await readSession(storage).catch(() => undefined);
  const conversationId = session?.runtime.conversationId ?? (await storage.get<string>(CLAIMED_CONVERSATION));
  await removeSession(storage);

  // A Thread that hasn't started this time has nothing running in memory; its stored run goes with the storage.
  if (lifecycle.isStarted()) {
    const stop = async () => {
      if (conversationId !== undefined) await harness.abort({ session: conversationId });
      await harness.dispose();
    };

    await Promise.race([stop().catch(() => undefined), sleep(STOP_WITHIN_MS)]);
  }

  await lifecycle.disableAlarms();
  await storage.deleteAll();
}

/** Wakes the Catalog when an archived session's retention ends. */
export async function scheduleArchived(storage: DurableObjectStorage, env: Env, row: StoredSessionSummary) {
  if (row.archivedAt !== null) await wakeBy(storage, Date.parse(row.archivedAt) + deletionSettings(env).retentionMs);
}

/**
 * Starts the deletion of each archived session past its retention, oldest first: its Thread claims it, then its
 * tombstone is written. A crash between the two is safe, since the row stays and the Thread then answers `gone`. A
 * session the Thread kept (unarchived, or archived again since) has its stale row filed where the Thread says. Returns
 * when to look again.
 */
async function startDue(storage: DurableObjectStorage, env: Env, retentionMs: number, retryMs: number) {
  let next = Infinity;

  for (const row of await archivedRows(storage)) {
    const due = Date.parse(row.archivedAt ?? '') + retentionMs;

    if (due > Date.now()) return Math.min(next, due);

    try {
      const claim = await threadStub(env, row.sessionId).claimDeletion(
        new Date(Date.now() - retentionMs).toISOString(),
      );

      if (claim.state !== 'kept') await tombstone(storage, row.sessionId);
      else {
        await refile(storage, row, claim.archivedAt);

        if (claim.archivedAt !== null) next = Math.min(next, Date.parse(claim.archivedAt) + retentionMs);
      }
    } catch (error) {
      if (error instanceof Error) logFault('Session deletion claim failed', error, row.sessionId);
      next = Math.min(next, Date.now() + retryMs);
    }
  }

  return next;
}

/** Deletes every R2 object under `prefix`, a page at a time, until a listing finds none. */
async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  for (;;) {
    const { objects } = await bucket.list({ prefix });

    if (objects.length === 0) return;
    await bucket.delete(objects.map(({ key }) => key));
  }
}

/** Hands the session's sandboxes to the sweep, which deletes `deleting` entries on this same alarm. */
async function claimWorkspaces(storage: DurableObjectStorage, sessionId: string): Promise<void> {
  await storage.transaction(async (tx) => {
    for (const entry of await listWorkspaces(tx)) {
      if (entry.sessionId === sessionId && entry.state !== 'deleting' && entry.state !== 'deleted')
        await writeWorkspace(tx, { ...entry, state: 'deleting' });
    }
  });
}

/**
 * Runs every step a deletion still owes. Each is idempotent, so one that throws is simply tried again. The second
 * teardown waits `retryMs` after the first, so a request that was already past the Thread's 404 check has ended and
 * whatever it wrote is removed. Returns when to run again.
 */
async function advance(storage: DurableObjectStorage, env: Env, deletion: StoredSessionDeletion, retryMs: number) {
  const thread = threadStub(env, deletion.sessionId);
  let { tornDownAt } = deletion;

  if (tornDownAt === null) {
    await thread.teardown();
    tornDownAt = new Date().toISOString();
    await writeDeletion(storage, { ...deletion, tornDownAt });
  }

  await claimWorkspaces(storage, deletion.sessionId);
  await deletePrefix(env.ATTACHMENTS, `${deletion.sessionId}/`);
  const second = Date.parse(tornDownAt) + retryMs;

  if (Date.now() < second) return second;
  await thread.teardown();
  const workspaces = await listWorkspaces(storage);

  // A sandbox delete the sweep couldn't finish is tried again on the next wake.
  if (workspaces.some((entry) => entry.sessionId === deletion.sessionId && entry.state === 'deleting'))
    return Date.now() + retryMs;

  await writeDeletion(storage, { ...deletion, tornDownAt, completedAt: new Date().toISOString() });

  return Infinity;
}

/**
 * The alarm's deletion work: starts the deletions that are due, then advances each one not yet complete. Runs before
 * the sweep, which deletes the sandboxes it marked. Returns when it next needs to run; a failed step never throws.
 */
export async function runDeletions(storage: DurableObjectStorage, env: Env): Promise<number> {
  const { retentionMs, retryMs } = deletionSettings(env);
  let next = await startDue(storage, env, retentionMs, retryMs);

  for (const deletion of await listDeletions(storage)) {
    if (deletion.completedAt !== null) continue;

    try {
      next = Math.min(next, await advance(storage, env, deletion, retryMs));
    } catch (error) {
      if (error instanceof Error) logFault('Session deletion step failed', error, deletion.sessionId);
      next = Math.min(next, Date.now() + retryMs);
    }
  }

  return next;
}
