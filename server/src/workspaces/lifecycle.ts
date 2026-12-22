/**
 * Path: server/src/workspaces/lifecycle.ts
 * Used by: server/src/services.ts, server/src/sandbox/host.ts.
 * Purpose: Each session's sandbox through its life: the slot it takes under the cap, its live state, resume, replacement, keep-alive and idle deadline.
 */

import type { Session } from '@cloud-swe/protocol';
import { type SessionCreation, type WorkspaceEntry, WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { Effect } from 'effect';
import { HTTPException } from 'hono/http-exception';

import { singleFlight } from '../concurrency.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { logFault } from '../errors.ts';
import { WorkspaceError } from './errors.ts';
import { inspectWorkspace, renewWorkspace, resumeWorkspace, settle, waitForWorkspace } from './index.ts';
import { admitReplacement, atCapacity, Provisioner, type ReplacementRefusal } from './provision.ts';
import { timingSettings, workspaceSettings } from './settings.ts';
import { changeWorkspace, listWorkspaces, readWorkspace, sessionCreation, writeWorkspace } from './store.ts';

type State = Session['workspace']['state'];

type ResumeResult = { ok: true } | { ok: false; reason: 'limit' | 'expired' | 'unavailable' };

type Replacement = { ok: true; workspaceId: WorkspaceEntry['id'] } | ReplacementRefusal;

const RESUME_REFUSED = {
  limit: 'The session workspace is stopped and the sandbox limit is reached; stop another session to resume it',
  expired: 'The session workspace was deleted or its saved disk expired',
  unavailable: 'The session workspace is stopped and could not be resumed; try again',
} as const;

const record = ({ id, sessionId, provider, sandboxId }: WorkspaceEntry) =>
  WorkspaceRecord.parse({ id, sessionId, provider, sandboxId });

/** Runs a workspace Effect and returns its failure instead of throwing. */
async function failure(effect: Effect.Effect<unknown, WorkspaceError>): Promise<WorkspaceError | undefined> {
  const result = await settle(effect);

  return result instanceof WorkspaceError ? result : undefined;
}

/**
 * Stored `running` means the sandbox counts toward the cap: it is on, or the provider has not yet told us it stopped.
 * Providers auto-stop silently, so the stored state can be stale. Whenever it matters (a read of the state, a resume, a
 * full cap), the live state is inspected and the stored one corrected.
 *
 * Callers name a sandbox by its session and workspace ID. Every method refuses one that isn't that session's, and any
 * sandbox of a deleted session, so a tool can't select another's.
 */
export class Workspaces {
  private readonly checked = new Map<string, { state: State; at: number }>();
  private readonly resuming = singleFlight<ResumeResult>();
  // Sandboxes a resume found stopped or still coming up. A resume of a running one only checks it, and its state must
  // not read as `starting` meanwhile.
  private readonly waking = new Set<string>();
  private readonly replacing = singleFlight<Replacement>();
  // Provider resumes of each sandbox: how many are in flight, and a count that moves when one starts or ends.
  private readonly flights = new Map<string, { open: number; moves: number }>();
  private readonly provisioner: Provisioner;
  private readonly db: StateDb;
  private readonly env: Env;

  constructor(db: StateDb, env: Env) {
    this.db = db;
    this.env = env;
    this.provisioner = new Provisioner(db, env);
  }

  private owned(sessionId: string, workspaceId: string): WorkspaceEntry {
    if (!sessionCreation(this.db, sessionId)) throw new Error('The session was deleted');
    const entry = readWorkspace(this.db, workspaceId);

    if (entry?.sessionId !== sessionId) throw new Error('Workspace binding mismatch');

    return entry;
  }

  private setState(id: string, state: WorkspaceEntry['state']) {
    changeWorkspace(this.db, id, (entry) => ({ ...entry, state }));
  }

  /**
   * Makes the entry count toward the cap and records activity. One stored as running already holds a slot. One stored
   * as stopped gave its slot up, so it takes one only while the cap has room, in the same step as that check. One the
   * sweep has claimed is `expired`: its sandbox is being deleted, so nothing may resume or use it.
   */
  private takeSlot(id: string): 'ok' | 'limit' | 'expired' {
    return this.db.transaction(() => {
      const current = readWorkspace(this.db, id);

      if (!current) throw new Error('Workspace not found');

      if (current.state === 'deleted') return 'expired';

      if (current.state === 'stopped' && atCapacity(this.db, this.env, id)) return 'limit';
      writeWorkspace(this.db, { ...current, state: 'running', lastActiveAt: new Date().toISOString() });

      return 'ok';
    });
  }

  /** Takes a slot for the entry, correcting a full cap against the provider before refusing. Undefined once it holds one. */
  private async claim(entry: WorkspaceEntry): Promise<ResumeResult | undefined> {
    let slot = this.takeSlot(entry.id);

    if (slot === 'limit' && (await this.hasRoom(entry.id))) slot = this.takeSlot(entry.id);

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

  private async inspect(entry: WorkspaceEntry): Promise<State> {
    const flight = this.flight(entry.id);
    const { moves } = flight;

    // After a provider switch this server can't reach the old sandbox, and an unreachable read would keep its slot.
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
      this.setState(entry.id, believed);

    return live;
  }

  private async stateOf(entry: WorkspaceEntry, fresh: boolean): Promise<State> {
    if (entry.state === 'deleted') return 'deleted';

    if (this.waking.has(entry.id)) return 'starting';
    const hit = this.checked.get(entry.id);

    if (!fresh && hit && Date.now() - hit.at < timingSettings(this.env).sandboxStateCacheMs) return hit.state;

    return this.inspect(entry);
  }

  /** Whether another sandbox may run. When the stored count says no, correct it against the provider before refusing. */
  private async hasRoom(except?: string): Promise<boolean> {
    if (!atCapacity(this.db, this.env, except)) return true;

    // A sandbox being resumed may still read `stopped`; its resume sets the state when it is done.
    await Promise.all(
      listWorkspaces(this.db)
        .filter((entry) => entry.state === 'running' && !this.resuming.has(entry.id))
        .map((entry) => this.inspect(entry)),
    );

    return !atCapacity(this.db, this.env, except);
  }

  /**
   * Runs an admission, which counts stored state in one transaction with the intent it writes, so parallel ones can't
   * pass the cap together. A full cap is corrected against the provider first.
   */
  async admit<T>(admission: () => T): Promise<T> {
    await this.hasRoom();

    return admission();
  }

  /** Makes sure an admitted sandbox exists and runs. */
  ensure(creation: SessionCreation): Promise<WorkspaceEntry> {
    return this.provisioner.ensure(creation);
  }

  /** The state clients see. `fresh` skips the short-lived cache. */
  async state(sessionId: string, workspaceId: string, fresh = false): Promise<State> {
    return this.stateOf(this.owned(sessionId, workspaceId), fresh);
  }

  /**
   * The sandbox a tool works in. The provider may pause one mid-run between keep-alive ticks, so a stopped one is
   * resumed, within the cap. Refuses one that can't run, so a tool says why instead of failing opaquely.
   */
  async binding(sessionId: string, workspaceId: string): Promise<WorkspaceRecord> {
    const entry = this.owned(sessionId, workspaceId);

    if (entry.state === 'deleted') throw new Error(RESUME_REFUSED.expired);

    if (entry.state === 'stopped') {
      const resumed = await this.resumeEntry(entry);

      if (!resumed.ok) throw new Error(RESUME_REFUSED[resumed.reason]);
    }

    return record(entry);
  }

  /** The sandbox only when the provider says it runs right now, for work that must never wake it. */
  async running(sessionId: string, workspaceId: string): Promise<{ state: State; workspace?: WorkspaceRecord }> {
    const entry = this.owned(sessionId, workspaceId);
    const state = await this.stateOf(entry, true);

    return state === 'running' ? { state, workspace: record(entry) } : { state };
  }

  /**
   * Client activity, the one path for anything the app opens that needs the sandbox: wakes a stopped one under the cap,
   * runs `work` on it, then sets its deadline to the idle TTL from now. That comes after the work because the work's own
   * E2B connect leaves a longer default deadline. Never starts a run or replaces a deleted sandbox.
   */
  async whileActive<T>(
    sessionId: string,
    workspaceId: string,
    work: (workspace: WorkspaceRecord) => Promise<T>,
  ): Promise<{ ok: true; value: T } | Extract<ResumeResult, { ok: false }>> {
    const entry = this.owned(sessionId, workspaceId);
    const woken = await this.resumeEntry(entry);

    if (!woken.ok) return woken;

    try {
      return { ok: true, value: await work(record(entry)) };
    } finally {
      // When this fails the sandbox keeps the deadline it had, and the answer doesn't depend on it. The idle TTL is
      // never shorter than a run's own deadline in practice: both are three keep-alive intervals up to ten minutes.
      await failure(renewWorkspace(this.env, entry.sandboxId, workspaceSettings(this.env).idleTtlSeconds));
    }
  }

  /** Starts the session's sandbox if it is stopped. Concurrent callers share one resume. */
  async resume(sessionId: string, workspaceId: string): Promise<ResumeResult> {
    return this.resumeEntry(this.owned(sessionId, workspaceId));
  }

  private resumeEntry(entry: WorkspaceEntry): Promise<ResumeResult> {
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
        this.setState(entry.id, 'deleted');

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
      this.setState(entry.id, 'deleted');

      return { ok: false, reason: 'expired' };
    }

    return after === 'running' ? { ok: true } : { ok: false, reason: 'unavailable' };
  }

  /** A new, empty sandbox for a session whose sandbox was deleted. Retried messages share one replacement. */
  async replace(sessionId: string, oldWorkspaceId: string): Promise<Replacement> {
    if (this.owned(sessionId, oldWorkspaceId).state !== 'deleted') throw new Error('Workspace is not deleted');

    return this.replacing.run(oldWorkspaceId, async () => {
      const admitted = await this.admit(() => admitReplacement(this.db, this.env, sessionId, oldWorkspaceId));

      if (!admitted.ok) return admitted;

      try {
        const workspace = await this.ensure(admitted.creation);

        return { ok: true, workspaceId: workspace.id };
      } catch (error) {
        // A sandbox that is not ready yet is expected; anything else is a fault worth seeing.
        if (error instanceof Error && !(error instanceof HTTPException))
          logFault('Sandbox replacement failed', error, sessionId);

        return { ok: false, reason: 'unavailable' };
      }
    });
  }

  /**
   * One keep-alive step. `active` pushes the auto-stop deadline out and counts as activity. `finished` shortens it
   * to the idle TTL so the sandbox stops soon after the run and frees its slot.
   * Returns the live state when the sandbox turns out to be stopped or deleted; any other failure throws for retry.
   * E2B pauses a sandbox at its plan's limit even mid-run, keeping its processes, so an active run resumes it instead
   * of renewing it. One seen stopped gave its slot up, so it comes back as any resume does, within the cap; a full cap
   * is a failure, and the next tick tries again.
   */
  async keepAlive(sessionId: string, workspaceId: string, mode: 'active' | 'finished'): Promise<State> {
    const entry = this.owned(sessionId, workspaceId);

    if (entry.state === 'deleted') return 'deleted';
    const active = mode === 'active';

    if (active && entry.state === 'stopped') {
      const resumed = await this.resumeEntry(entry);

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

    if (active && this.takeSlot(entry.id) === 'expired') return 'deleted';

    return 'running';
  }
}
