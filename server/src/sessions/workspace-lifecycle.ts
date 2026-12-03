/**
 * Path: server/src/sessions/workspace-lifecycle.ts
 * Used by: server/src/sessions/catalog.ts.
 * Purpose: The catalog's view of each sandbox: admission and provisioning, believed state, live inspection, resume, replacement, keep-alive renewals and the delete sweep for idle and orphaned sandboxes.
 */

import type { Session } from '@cloud-swe/protocol';
import type { SessionCreation, WorkspaceEntry } from '@cloud-swe/protocol/storage';
import { Effect } from 'effect';
import { HTTPException } from 'hono/http-exception';

import type { Env } from '../env.ts';
import { logEvent, logFault } from '../errors.ts';
import { WorkspaceError } from '../workspaces/errors.ts';
import {
  deleteWorkspace,
  inspectWorkspace,
  listSandboxes,
  renewWorkspace,
  resumeWorkspace,
  settle,
  waitForWorkspace,
} from '../workspaces/index.ts';
import { timingSettings, workspaceSettings } from '../workspaces/settings.ts';
import { catalogId, listWorkspaces, readWorkspace, wakeBy, writeWorkspace } from './catalog-store.ts';
import { admitReplacement, atCapacity, ensureWorkspace, type ReplacementRefusal } from './create.ts';
import { singleFlight } from './idempotency.ts';

type State = Session['workspace']['state'];

type ResumeResult = { ok: true } | { ok: false; reason: 'limit' | 'expired' | 'unavailable' };

type Replacement = { ok: true; workspaceId: WorkspaceEntry['id'] } | ReplacementRefusal;

// A failed delete is tried again after this long.
const DELETE_RETRY_MS = 60 * 60 * 1000;

/** Runs a workspace Effect and returns its failure instead of throwing. */
async function failure(effect: Effect.Effect<unknown, WorkspaceError>): Promise<WorkspaceError | undefined> {
  const result = await settle(effect);

  return result instanceof WorkspaceError ? result : undefined;
}

/**
 * Stored `running` means the sandbox counts toward the cap: it is on, or the provider has not yet told us it stopped.
 * Providers auto-stop silently, so the stored state can be stale. Whenever it matters (a read of the state, a resume, a
 * full cap), the live state is inspected and the stored one corrected.
 */
export class WorkspaceLifecycle {
  private readonly checked = new Map<string, { state: State; at: number }>();
  private readonly resuming = singleFlight<ResumeResult>();
  // Sandboxes a resume found stopped or still coming up. A resume of a running one only checks it, and its Git and
  // network calls in flight must not be refused as `starting` meanwhile.
  private readonly waking = new Set<string>();
  private readonly replacing = singleFlight<Replacement>();
  // Provider resumes of each sandbox: how many are in flight, and a count that moves when one starts or ends.
  private readonly flights = new Map<string, { open: number; moves: number }>();
  private readonly ctx: DurableObjectState;
  private readonly storage: DurableObjectStorage;
  private readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.storage = ctx.storage;
    this.env = env;
  }

  /** Applies a change to one stored entry atomically. A deleted entry never comes back. */
  private async patch(id: string, change: (entry: WorkspaceEntry) => WorkspaceEntry): Promise<void> {
    await this.storage.transaction(async (tx) => {
      const current = await readWorkspace(tx, id);

      if (!current) throw new Error('Workspace not found');

      const next = change(current);

      if (current.state !== 'deleted' || next.state === 'deleted') await writeWorkspace(tx, next);
    });
  }

  private async setState(id: string, state: WorkspaceEntry['state']): Promise<void> {
    await this.patch(id, (entry) => ({ ...entry, state }));
  }

  /**
   * Makes the entry count toward the cap and records activity. One stored as running already holds a slot. One stored
   * as stopped gave its slot up, so it takes one only while the cap has room, in the same step as that check. One the
   * sweep has claimed is `expired`: its sandbox is being deleted, so nothing may resume or use it.
   */
  private async takeSlot(id: string): Promise<'ok' | 'limit' | 'expired'> {
    const slot = await this.storage.transaction(async (tx) => {
      const current = await readWorkspace(tx, id);

      if (!current) throw new Error('Workspace not found');

      if (current.state === 'deleted') return 'expired';

      if (current.state === 'stopped' && (await atCapacity(tx, this.env, id))) return 'limit';
      await writeWorkspace(tx, { ...current, state: 'running', lastActiveAt: new Date().toISOString() });

      return 'ok';
    });

    await this.scheduleSweep();

    return slot;
  }

  /** Takes a slot for the entry, correcting a full cap against the provider before refusing. Undefined once it holds one. */
  private async claim(entry: WorkspaceEntry): Promise<ResumeResult | undefined> {
    let slot = await this.takeSlot(entry.id);

    if (slot === 'limit' && (await this.hasRoom(entry.id))) slot = await this.takeSlot(entry.id);

    return slot === 'ok' ? undefined : { ok: false, reason: slot };
  }

  private flight(id: string) {
    const known = this.flights.get(id);

    if (known) return known;
    const flight = { open: 0, moves: 0 };
    this.flights.set(id, flight);

    return flight;
  }

  /** Resumes the sandbox at the provider with a fresh deadline, as a flight `inspect` can see. */
  private async resumeAtProvider(entry: WorkspaceEntry): Promise<WorkspaceError | undefined> {
    const flight = this.flight(entry.id);
    flight.open++;
    flight.moves++;

    try {
      return await failure(resumeWorkspace(this.env, entry.sandboxId, workspaceSettings(this.env).ttlSeconds));
    } finally {
      flight.open--;
      flight.moves++;
    }
  }

  // Never later than an alarm already set: an archived session's deletion can hold one weeks away.
  private async scheduleSweep(): Promise<void> {
    await wakeBy(this.storage, Date.now() + workspaceSettings(this.env).deleteAfterMs);
  }

  private async inspect(entry: WorkspaceEntry): Promise<State> {
    const flight = this.flight(entry.id);
    const { moves } = flight;

    // After a provider switch this Worker can't reach the old sandbox, and an unreachable read would keep its slot.
    const live =
      entry.provider === this.env.WORKSPACE_BACKEND
        ? await Effect.runPromise(
            inspectWorkspace(this.env, entry.sandboxId).pipe(Effect.orElseSucceed((): State => 'unreachable')),
          )
        : 'deleted';

    // A resume turns `stopped` into `running`. One that overlapped this read may have done so since, and writing
    // `stopped` then would give the running sandbox's slot away.
    if (live === 'stopped' && (flight.open > 0 || flight.moves !== moves)) return live;

    this.checked.set(entry.id, { state: live, at: Date.now() });

    // An unreachable read says nothing about the sandbox.
    const believed = live === 'starting' ? 'running' : live;

    if ((believed === 'running' || believed === 'stopped' || believed === 'deleted') && believed !== entry.state)
      await this.setState(entry.id, believed);

    return live;
  }

  /** The state clients see. `fresh` skips the short-lived cache. */
  async state(entry: WorkspaceEntry, fresh: boolean): Promise<State> {
    if (entry.state === 'deleted') return 'deleted';

    if (this.waking.has(entry.id)) return 'starting';
    const hit = this.checked.get(entry.id);

    const freshMs = timingSettings(this.env).sandboxStateCacheMs;

    if (!fresh && hit && Date.now() - hit.at < freshMs) return hit.state;

    return this.inspect(entry);
  }

  /** Whether another sandbox may run. When the stored count says no, correct it against the provider before refusing. */
  private async hasRoom(except?: string): Promise<boolean> {
    if (!(await atCapacity(this.storage, this.env, except))) return true;
    const entries = await listWorkspaces(this.storage);

    // A sandbox being resumed may still read `stopped`; its resume sets the state when it is done.
    await Promise.all(
      entries
        .filter((entry) => entry.state === 'running' && !this.resuming.has(entry.id))
        .map((entry) => this.inspect(entry)),
    );

    return !(await atCapacity(this.storage, this.env, except));
  }

  /**
   * Runs an admission under the Catalog's gate, so parallel creations provision their sandboxes concurrently. A full
   * cap is corrected against the provider first, because the admission itself only counts stored state.
   */
  async admit<T>(admission: () => Promise<T>): Promise<T> {
    await this.hasRoom();

    return this.ctx.blockConcurrencyWhile(admission);
  }

  /** Makes sure an admitted sandbox exists and runs, and that the delete sweep will see it. */
  async ensure(creation: SessionCreation): Promise<WorkspaceEntry> {
    // Even when this fails: the create may still have made a sandbox, which only the orphan sweep would delete.
    try {
      return await ensureWorkspace(this.storage, this.env, creation);
    } finally {
      await this.scheduleSweep();
    }
  }

  /** Start the session's sandbox if it is stopped. Concurrent callers share one resume. */
  resume(entry: WorkspaceEntry): Promise<ResumeResult> {
    return this.resuming.run(entry.id, () => this.startResume(entry));
  }

  private async startResume(entry: WorkspaceEntry): Promise<ResumeResult> {
    if (entry.state === 'deleted') return { ok: false, reason: 'expired' };
    const live = await this.inspect(entry);

    if (live === 'deleted') return { ok: false, reason: 'expired' };

    // The read may be a moment old: a sandbox that has since stopped and lost its slot must win one again.
    if (live === 'running') return (await this.claim(entry)) ?? { ok: true };

    this.waking.add(entry.id);

    try {
      return await this.wake(entry, live);
    } finally {
      this.waking.delete(entry.id);
    }
  }

  private async wake(entry: WorkspaceEntry, live: State): Promise<ResumeResult> {
    if (live === 'stopped') {
      // Counted toward the cap while starting, so a second resume cannot overshoot it. Refused when the cap is full,
      // or when the sweep claimed the sandbox while this resume was inspecting it.
      const refused = await this.claim(entry);

      if (refused) return refused;
      const failed = await this.resumeAtProvider(entry);

      if (failed?.reason === 'expired') {
        await this.setState(entry.id, 'deleted');

        return { ok: false, reason: 'expired' };
      }

      if (failed) {
        // The resume may have started it anyway. Keep counting it unless the provider says otherwise.
        await this.inspect({ ...entry, state: 'running' });

        return { ok: false, reason: 'unavailable' };
      }
    } else if (live !== 'starting') {
      return { ok: false, reason: 'unavailable' };
    }

    const after = await Effect.runPromise(
      waitForWorkspace(this.env, entry.sandboxId).pipe(Effect.orElseSucceed((): State => 'unreachable')),
    );

    this.checked.set(entry.id, { state: after, at: Date.now() });

    if (after === 'deleted') {
      await this.setState(entry.id, 'deleted');

      return { ok: false, reason: 'expired' };
    }

    if (after !== 'running') return { ok: false, reason: 'unavailable' };

    await this.scheduleSweep();

    return { ok: true };
  }

  /** A new, empty sandbox for a session whose sandbox was deleted. Retried messages share one replacement. */
  async replace(old: WorkspaceEntry): Promise<Replacement> {
    if (old.state !== 'deleted') throw new Error('Workspace is not deleted');

    return this.replacing.run(old.id, async () => {
      const admitted = await this.admit(() => admitReplacement(this.storage, this.env, old.sessionId, old.id));

      if (!admitted.ok) return admitted;

      try {
        const workspace = await this.ensure(admitted.creation);

        return { ok: true, workspaceId: workspace.id };
      } catch (error) {
        // A sandbox that is not ready yet is expected; anything else is a fault worth seeing.
        if (error instanceof Error && !(error instanceof HTTPException))
          logFault('Sandbox replacement failed', error, old.sessionId);

        return { ok: false, reason: 'unavailable' };
      }
    });
  }

  /**
   * One keep-alive step. `active` pushes the auto-stop deadline out and counts as activity. `finished` shortens it
   * to the idle TTL so the sandbox stops soon after the run and frees its slot.
   * Returns the live state when the sandbox turns out to be stopped or deleted; any other failure throws for retry.
   * E2B pauses a sandbox at its plan's limit even mid-run, keeping its processes, so an active run resumes it instead
   * of renewing it. One the Catalog has seen stopped gave its slot up, so it comes back as any resume does, within the
   * cap; a full cap is a failure, and the next tick tries again.
   */
  async keepAlive(entry: WorkspaceEntry, mode: 'active' | 'finished'): Promise<State> {
    if (entry.state === 'deleted') return 'deleted';
    const active = mode === 'active';

    if (active && entry.state === 'stopped') {
      const resumed = await this.resume(entry);

      if (resumed.ok) return 'running';

      if (resumed.reason === 'expired') return 'deleted';
      throw new Error('Keep-alive failed');
    }

    const failed = active
      ? await this.resumeAtProvider(entry)
      : await failure(renewWorkspace(this.env, entry.sandboxId, workspaceSettings(this.env).idleTtlSeconds));

    if (failed) {
      const live = await this.inspect(entry);

      if (live === 'deleted' || (live === 'stopped' && !active)) return live;
      throw new Error('Keep-alive failed');
    }

    if (active && (await this.takeSlot(entry.id)) === 'expired') return 'deleted';

    return 'running';
  }

  /**
   * Client activity: the app opened something that needs the sandbox, such as its files or changes. A stopped sandbox
   * is woken through resume(), under the cap, and no run starts. Then its deadline is set to the idle TTL from now, so
   * each look keeps it awake that much longer and nothing keeps it awake after; that is never shorter than a run's own
   * deadline in practice, as the idle TTL equals three keep-alive intervals up to ten minutes. A renew that fails means
   * the sandbox paused or went away since the resume: it is inspected, and the caller is told to try again.
   */
  async clientActivity(entry: WorkspaceEntry): Promise<ResumeResult> {
    const resumed = await this.resume(entry);

    if (!resumed.ok) return resumed;
    const ttl = workspaceSettings(this.env).idleTtlSeconds;

    if (!(await failure(renewWorkspace(this.env, entry.sandboxId, ttl)))) return { ok: true };
    const live = await this.inspect({ ...entry, state: 'running' });

    return { ok: false, reason: live === 'deleted' ? 'expired' : 'unavailable' };
  }

  /** The alarm's sweep: delete sandboxes idle past the limit or delete-pending, then orphans. Returns when it is next due. */
  async sweep(): Promise<number> {
    const { deleteAfterMs } = workspaceSettings(this.env);
    let next = Infinity;

    for (const { id } of await listWorkspaces(this.storage)) {
      // Each delete takes a while, so an entry from the list may have seen activity since. Decide on its current state.
      const entry = await readWorkspace(this.storage, id);

      if (!entry || (entry.state === 'deleted' && !entry.deletePending)) continue;
      const due = Date.parse(entry.lastActiveAt) + deleteAfterMs;

      if (due > Date.now() && !entry.deletePending) {
        next = Math.min(next, due);
        continue;
      }

      // Claimed first, so no message can resume or touch a sandbox that this call is about to delete.
      await this.patch(entry.id, (e) => ({ ...e, state: 'deleted', deletePending: true }));
      const failed = await failure(deleteWorkspace(this.env, entry.sandboxId));

      if (failed) next = Math.min(next, Date.now() + DELETE_RETRY_MS);
      else await this.patch(entry.id, ({ deletePending: _done, ...e }) => e);
    }

    return Math.min(next, await this.sweepOrphans(deleteAfterMs));
  }

  /**
   * Deletes this Catalog's sandboxes that no workspace entry points to, such as one whose create succeeded but whose
   * entry was never written. Only sandboxes stamped with this Catalog's ID are listed. One is left alone until it is as
   * old as the idle limit: a create in flight, or a retry that may still adopt its sandbox by metadata, is far younger.
   * Entries are never removed, so a sandbox the idle sweep is deleting or retrying still has its entry and is skipped
   * here. Returns when to look again.
   */
  private async sweepOrphans(minAgeMs: number): Promise<number> {
    const listed = await settle(listSandboxes(this.env, await catalogId(this.storage)));

    // A failed list deletes nothing, and is tried again later.
    if (listed instanceof WorkspaceError) {
      logEvent('Orphan sandbox list failed', { reason: listed.reason });

      return Date.now() + DELETE_RETRY_MS;
    }

    let next = Infinity;

    for (const { sandboxId, startedAt } of listed) {
      const due = startedAt + minAgeMs;

      if (due > Date.now()) {
        next = Math.min(next, due);
        continue;
      }

      // Read after listing, and again for each one: an entry written meanwhile claims its sandbox.
      if ((await listWorkspaces(this.storage)).some((entry) => entry.sandboxId === sandboxId)) continue;
      const failed = await failure(deleteWorkspace(this.env, sandboxId));

      if (failed) {
        logEvent('Orphan sandbox delete failed', { sandboxId, reason: failed.reason });
        next = Math.min(next, Date.now() + DELETE_RETRY_MS);
      } else logEvent('Orphan sandbox deleted', { sandboxId });
    }

    return next;
  }
}
