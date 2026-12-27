import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { singleFlight, untilAborted } from '../lib/concurrency.ts';
import { renderMessage, type Result, success } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { WorkspaceError } from './errors.ts';
import {
  inspectWorkspace,
  openSandbox,
  renewWorkspace,
  resumeWorkspace,
  type Sandbox,
  waitForWorkspace,
} from './index.ts';
import type { WorkspaceState as State } from './provider.ts';
import { admitReplacement, atCapacity, type FirstSandbox, Provisioner } from './provision.ts';
import { sandboxTtls } from './settings.ts';
import {
  changeWorkspace,
  holdsProvisioning,
  listWorkspaces,
  readWorkspace,
  type SessionCreation,
  sessionCreation,
  unanswered,
  unfinishedCreations,
  type WorkspaceEntry,
  writeWorkspace,
} from './store.ts';

/** Why a sandbox can't run: the cap is full, it is gone for good, or the provider didn't answer. */
type Refusal = 'limit' | 'expired' | 'unavailable';

const RESUME_REFUSED = {
  limit: 'The session workspace is stopped and the sandbox limit is reached; stop another session to resume it',
  expired: 'The session workspace was deleted or its saved disk expired',
  unavailable: 'The session workspace is stopped and could not be resumed; try again',
} as const;

/** An unanswered look says nothing about the sandbox. */
const stateOr = (answer: State | WorkspaceError): State => (answer instanceof WorkspaceError ? 'unreachable' : answer);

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
  private readonly resuming = singleFlight<Refusal | undefined>();
  // Sandboxes a resume found stopped or still coming up. A resume of a running one only checks it, and its state must
  // not read as `starting` meanwhile.
  private readonly waking = new Set<string>();
  private readonly replacing = singleFlight<WorkspaceEntry | Refusal>();
  // Provider resumes of each sandbox: how many are in flight, and a count that moves when one starts or ends.
  private readonly flights = new Map<string, { open: number; moves: number }>();
  private readonly provisioner: Provisioner;
  private readonly db: StateDb;
  private readonly env: Env;

  constructor(db: StateDb, env: Env, first: FirstSandbox) {
    this.db = db;
    this.env = env;

    this.provisioner = new Provisioner(db, env, {
      ...first,
      prepare: (creation, sandbox) => {
        // It was made a moment ago, so whoever looks next needn't wait for the provider to say that it runs.
        this.checked.set(sandbox.id, { state: 'running', at: Date.now() });

        return first.prepare(creation, sandbox);
      },
    });
  }

  /** The session's creation, and its sandbox's row: none while its first sandbox is being made, or could not be. */
  private owned(sessionId: string, workspaceId: string): { creation: SessionCreation; entry?: WorkspaceEntry } {
    const creation = sessionCreation(this.db, sessionId);

    if (!creation) throw new Error('The session was deleted');
    const entry = readWorkspace(this.db, workspaceId);

    if (entry ? entry.sessionId !== sessionId : creation.workspaceId !== workspaceId)
      throw new Error('Workspace binding mismatch');

    return { creation, entry };
  }

  /**
   * Starts making a chat's first sandbox in the background, unless it was made or is being made. False when the cap has
   * no room for it: an earlier attempt the provider refused gave its slot up, so this one must win one again.
   */
  async start(creation: SessionCreation): Promise<boolean> {
    const { workspaceId } = creation;
    const started = () => this.provisioner.isMaking(workspaceId) || readWorkspace(this.db, workspaceId) !== undefined;

    if (started()) return true;

    if (!holdsProvisioning(this.db, workspaceId)) {
      await this.hasRoom();

      if (started()) return true;

      if (!this.provisioner.holdSlot(workspaceId)) return false;
    }

    void this.provisioner.make(creation);

    return true;
  }

  /**
   * Goes on with the first sandboxes a stop of the server cut short. A replacement waits for the next message, as ever.
   * Either may have been asked for just before the stop.
   */
  recover() {
    for (const workspaceId of unanswered(this.db)) this.provisioner.mayLand(workspaceId);

    for (const creation of unfinishedCreations(this.db)) void this.provisioner.make(creation);
  }

  /** Once no chat's first sandbox is being made. */
  idle(): Promise<void> {
    return this.provisioner.idle();
  }

  /**
   * The session's sandbox for work that can't do without it. A first one still being made is waited for, until `signal`
   * aborts, and one that could not be made is tried again.
   */
  private async made(sessionId: string, workspaceId: string, signal?: AbortSignal): Promise<Result<WorkspaceEntry>> {
    const { creation, entry } = this.owned(sessionId, workspaceId);

    if (entry && !this.provisioner.isMaking(workspaceId)) return success(entry);

    // Without room for it, `make` answers so at once.
    await this.start(creation);
    const made = await untilAborted(this.provisioner.make(creation), signal);

    // Read again: the session may have been deleted meanwhile.
    return made.ok ? success(this.owned(sessionId, workspaceId).entry ?? made.value) : made;
  }

  private setState(id: string, state: WorkspaceEntry['state']) {
    changeWorkspace(this.db, id, (entry) => ({ ...entry, state }));
  }

  /**
   * Makes the entry count toward the cap and records activity. One stored as running already holds a slot. One stored
   * as stopped gave its slot up, so it takes one only while the cap has room, in the same step as that check. One the
   * sweep has claimed is `expired`: its sandbox is being deleted, so nothing may resume or use it.
   */
  private takeSlot(id: string): 'limit' | 'expired' | undefined {
    return this.db.transaction(() => {
      const current = readWorkspace(this.db, id);

      if (!current) throw new Error('Workspace not found');
      if (current.state === 'deleted') return 'expired';
      if (current.state === 'stopped' && atCapacity(this.db, this.env, id)) return 'limit';
      writeWorkspace(this.db, { ...current, state: 'running', lastActiveAt: new Date().toISOString() });

      return undefined;
    });
  }

  /** Takes a slot for the entry, correcting a full cap against the provider before refusing. */
  private async claim(entry: WorkspaceEntry): Promise<Refusal | undefined> {
    const refused = this.takeSlot(entry.id);

    return refused === 'limit' && (await this.hasRoom(entry.id)) ? this.takeSlot(entry.id) : refused;
  }

  private flight(id: string) {
    const known = this.flights.get(id);

    if (known) return known;
    const flight = { open: 0, moves: 0 };
    this.flights.set(id, flight);

    return flight;
  }

  /** Resumes the sandbox at the provider with a fresh deadline, as a flight `inspect` can see. */
  private async resumeAtProvider(entry: WorkspaceEntry): Promise<WorkspaceError | void> {
    const flight = this.flight(entry.id);
    flight.open++;
    flight.moves++;

    try {
      return await resumeWorkspace(this.env, entry.sandboxId, sandboxTtls(this.env).active);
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
        ? stateOr(await inspectWorkspace(this.env, entry.sandboxId))
        : 'deleted';

    // A resume turns `stopped` into `running`. One that overlapped this read may have done so since, and writing
    // `stopped` then would give the running sandbox's slot away.
    if (live === 'stopped' && (flight.open > 0 || flight.moves !== moves)) return live;

    this.checked.set(entry.id, { state: live, at: Date.now() });

    const believed = live === 'starting' ? 'running' : live;

    if ((believed === 'running' || believed === 'stopped' || believed === 'deleted') && believed !== entry.state)
      this.setState(entry.id, believed);

    return live;
  }

  private async stateOf(entry: WorkspaceEntry, fresh: boolean): Promise<State> {
    if (entry.state === 'deleted') return 'deleted';

    if (this.waking.has(entry.id)) return 'starting';
    const hit = this.checked.get(entry.id);

    if (!fresh && hit && Date.now() - hit.at < this.env.SANDBOX_STATE_CACHE_MS) return hit.state;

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

  /** The state clients see. `fresh` skips the short-lived cache. */
  async state(sessionId: string, workspaceId: string, fresh = false): Promise<State> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (this.provisioner.isMaking(workspaceId)) return 'starting';

    // Without a row its first sandbox could not be made. The next message, tool call or read tries again.
    return entry ? this.stateOf(entry, fresh) : 'unreachable';
  }

  /**
   * The sandbox a tool works in, waited for while it is being made, until `signal` aborts. The provider may pause one
   * mid-run between keep-alive ticks, so a stopped one is resumed, within the cap. Refuses one that can't run, so a tool
   * says why instead of failing opaquely.
   */
  async binding(sessionId: string, workspaceId: string, signal?: AbortSignal): Promise<Sandbox> {
    const made = await this.made(sessionId, workspaceId, signal);

    if (!made.ok) throw new Error(`The sandbox could not be started. ${renderMessage(made.code, made.params)}`);
    const entry = made.value;

    if (entry.state === 'deleted') throw new Error(RESUME_REFUSED.expired);

    // One another call is waking already reads `running`, and isn't usable yet.
    if (entry.state === 'stopped' || this.waking.has(entry.id)) {
      const refused = await untilAborted(this.resumeEntry(entry), signal);

      if (refused) throw new Error(RESUME_REFUSED[refused]);
    }

    return openSandbox(this.env, entry);
  }

  /** The sandbox only when the provider says it runs right now, for work that must never wake it. */
  async running(sessionId: string, workspaceId: string): Promise<{ state: State; sandbox?: Sandbox }> {
    const state = await this.state(sessionId, workspaceId, true);
    const { entry } = this.owned(sessionId, workspaceId);

    return entry && state === 'running' ? { state, sandbox: openSandbox(this.env, entry) } : { state };
  }

  /**
   * Client activity, the one path for anything the app opens that needs the sandbox: waits for one still being made,
   * wakes a stopped one under the cap, runs `work` on it, then sets its deadline to the idle TTL from now. That comes
   * after the work because the work's own E2B connect leaves a longer default deadline. Never starts a run or replaces a
   * deleted sandbox.
   */
  async whileActive<T>(
    sessionId: string,
    workspaceId: string,
    work: (sandbox: Sandbox) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; refused: Refusal }> {
    const made = await this.made(sessionId, workspaceId);

    if (!made.ok) return { ok: false, refused: made.code === 'sandbox_limit_reached' ? 'limit' : 'unavailable' };
    const entry = made.value;
    const refused = await this.resumeEntry(entry);

    if (refused) return { ok: false, refused };

    try {
      return { ok: true, value: await work(openSandbox(this.env, entry)) };
    } finally {
      // When this fails the sandbox keeps the deadline it had, and the answer doesn't depend on it. The idle TTL is
      // never shorter than a run's own deadline in practice: both are three keep-alive intervals up to ten minutes.
      await renewWorkspace(this.env, entry.sandboxId, sandboxTtls(this.env).idle);
    }
  }

  /**
   * Whether a message can be taken: undefined, or why not. Looks at the sandbox and counts as activity, so the sweep
   * leaves it, but wakes nothing: a stopped sandbox sleeps on until a tool needs it (`binding`). A first sandbox needs
   * only its slot here, and whatever needs the sandbox waits by itself.
   */
  async ready(sessionId: string, workspaceId: string): Promise<Refusal | undefined> {
    const { creation, entry } = this.owned(sessionId, workspaceId);

    if (!entry || this.provisioner.isMaking(workspaceId)) return (await this.start(creation)) ? undefined : 'limit';

    if (entry.state !== 'deleted') await this.inspect(entry);
    changeWorkspace(this.db, entry.id, (now) => ({ ...now, lastActiveAt: new Date().toISOString() }));

    // Read again: the sweep may have claimed it meanwhile, and then its sandbox is being deleted.
    return readWorkspace(this.db, entry.id)?.state === 'deleted' ? 'expired' : undefined;
  }

  private resumeEntry(entry: WorkspaceEntry): Promise<Refusal | undefined> {
    return this.resuming.run(entry.id, () => this.startResume(entry));
  }

  private async startResume(entry: WorkspaceEntry): Promise<Refusal | undefined> {
    if (entry.state === 'deleted') return 'expired';
    const live = await this.inspect(entry);

    if (live === 'deleted') return 'expired';

    // The read may be a moment old: a sandbox that has since stopped and lost its slot must win one again.
    if (live === 'running') return this.claim(entry);

    this.waking.add(entry.id);

    try {
      return await tracedWake(
        entry.sessionId,
        'resume',
        () => this.wake(entry, live),
        (refused) => refused,
      );
    } finally {
      this.waking.delete(entry.id);
    }
  }

  private async wake(entry: WorkspaceEntry, live: State): Promise<Refusal | undefined> {
    if (live === 'stopped') {
      // Counted toward the cap while starting, so a second resume cannot overshoot it. Refused when the cap is full,
      // or when the sweep claimed the sandbox while this resume was inspecting it.
      const refused = await this.claim(entry);

      if (refused) return refused;
      const failed = await this.resumeAtProvider(entry);

      if (failed?.reason === 'expired') {
        this.setState(entry.id, 'deleted');

        return 'expired';
      }

      if (failed) {
        // The resume may have started it anyway. Keep counting it unless the provider says otherwise.
        await this.inspect({ ...entry, state: 'running' });

        return 'unavailable';
      }
    } else if (live !== 'starting') {
      return 'unavailable';
    }

    const after = stateOr(await waitForWorkspace(this.env, entry.sandboxId));

    this.checked.set(entry.id, { state: after, at: Date.now() });

    if (after === 'deleted') {
      this.setState(entry.id, 'deleted');

      return 'expired';
    }

    return after === 'running' ? undefined : 'unavailable';
  }

  /** A new, empty sandbox for a session whose sandbox was deleted. Retried messages share one replacement. */
  async replace(sessionId: string, oldWorkspaceId: string): Promise<WorkspaceEntry | Refusal> {
    if (this.owned(sessionId, oldWorkspaceId).entry?.state !== 'deleted') throw new Error('Workspace is not deleted');

    return this.replacing.run(oldWorkspaceId, async () => {
      const creation = await this.admit(() => admitReplacement(this.db, this.env, sessionId, oldWorkspaceId));

      if (typeof creation === 'string') return creation;
      const made = await this.provisioner.ensure(creation);

      return made.ok ? made.value : 'unavailable';
    });
  }

  /**
   * One keep-alive step. `active` pushes the auto-stop deadline out and counts as activity. `finished` shortens it
   * to the idle TTL so the sandbox stops soon after the run and frees its slot.
   * Returns the live state when the sandbox turns out to be stopped or deleted; any other failure throws for retry.
   * E2B pauses a sandbox at its plan's limit even mid-run, keeping its processes, so an active run resumes it instead
   * of renewing it. One seen stopped gave its slot up, so it comes back as any resume does, within the cap; a full cap
   * is a failure, and the next tick tries again. A first sandbox without a row reads `starting`: it has its own deadline
   * once it is made, and a tick never tries again to make one.
   */
  async keepAlive(sessionId: string, workspaceId: string, mode: 'active' | 'finished'): Promise<State> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (!entry || this.provisioner.isMaking(workspaceId)) return 'starting';

    if (entry.state === 'deleted') return 'deleted';
    const active = mode === 'active';

    if (active && entry.state === 'stopped') {
      const refused = await this.resumeEntry(entry);

      if (!refused) return 'running';

      if (refused === 'expired') return 'deleted';
      throw new Error('Keep-alive failed');
    }

    const failed = active
      ? await this.resumeAtProvider(entry)
      : await renewWorkspace(this.env, entry.sandboxId, sandboxTtls(this.env).idle);

    if (failed) {
      const live = await this.inspect(entry);

      if (live === 'deleted' || (live === 'stopped' && !active)) return live;
      throw new Error('Keep-alive failed');
    }

    if (active && this.takeSlot(entry.id) === 'expired') return 'deleted';

    return 'running';
  }
}
