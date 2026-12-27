import type { ApiErrorCode } from '@cloud-swe/protocol';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { singleFlight, untilAborted } from '../lib/concurrency.ts';
import { logEvent, logFault, renderMessage, type Result, success } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { madeNothing, WorkspaceError } from './errors.ts';
import {
  canCopy,
  copyWorkspace,
  deleteWorkspace,
  inspectWorkspace,
  openSandbox,
  renewWorkspace,
  resumeWorkspace,
  type Sandbox,
  sleepWorkspace,
  waitForWorkspace,
} from './index.ts';
import type { WorkspaceState as State } from './provider.ts';
import { admitReplacement, atCapacity, type FirstSandbox, Provisioner } from './provision.ts';
import { type Place, RoomLine, type TurnedAway } from './room.ts';
import { sandboxTtls } from './settings.ts';
import {
  changeWorkspace,
  hasOwnLimits,
  heldProvisioning,
  installationId,
  isGone,
  listWorkspaces,
  readWorkspace,
  type SessionCreation,
  sessionCreation,
  unanswered,
  unfinishedCreations,
  type WorkspaceEntry,
  type WorkspaceProvider,
  writeWorkspace,
} from './store.ts';

/** Why a sandbox can't run: the cap or our own server is full, it is gone for good, or the provider didn't answer. */
export type Refusal = 'limit' | 'no_room' | 'expired' | 'unavailable';

const RESUME_REFUSED = {
  limit: 'The session workspace is stopped and the sandbox limit is reached; stop another session to resume it',
  no_room: `The session workspace is stopped, and it could not be resumed. ${renderMessage('sandbox_no_room')}`,
  expired: 'The session workspace was deleted or its saved disk expired',
  unavailable: 'The session workspace is stopped and could not be resumed; try again',
} as const;

/** Why one that could not be made can't run. */
function refusalOf(code: ApiErrorCode): Refusal {
  if (code === 'sandbox_limit_reached') return 'limit';

  return code === 'sandbox_no_room' ? 'no_room' : 'unavailable';
}

/** Whether waiting in line for room may still wake a sandbox that was refused, or make one. */
const notWoken = (refused: Refusal | 'unneeded' | undefined) =>
  refused === 'limit' || refused === 'expired' ? undefined : refused;

function notMade(made: Result<WorkspaceEntry>) {
  if (made.ok) return undefined;
  if (made.code === 'sandbox_no_room') return 'no_room';

  return made.code === 'sandbox_unreachable' ? 'unavailable' : undefined;
}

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
  // Being put to sleep by this server. Our own server calls such a sandbox running until it sleeps, and refuses its calls.
  private readonly sleeping = new Map<string, Promise<void>>();
  private readonly replacing = singleFlight<WorkspaceEntry | Refusal>();
  // Provider resumes of each sandbox: how many are in flight, and a count that moves when one starts or ends.
  private readonly flights = new Map<string, { open: number; moves: number }>();
  private readonly room: RoomLine;
  private readonly provisioner: Provisioner;
  private readonly db: StateDb;
  private readonly env: Env;

  constructor(db: StateDb, env: Env, first: FirstSandbox) {
    this.db = db;
    this.env = env;

    this.room = new RoomLine(env, first.changed);

    this.provisioner = new Provisioner(
      db,
      env,
      {
        ...first,
        prepare: (creation, sandbox) => {
          // It was made a moment ago, so whoever looks next needn't wait for the provider to say that it runs.
          this.checked.set(sandbox.id, { state: 'running', at: Date.now() });

          return first.prepare(creation, sandbox);
        },
      },
      this.room,
    );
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

    if (!heldProvisioning(this.db, workspaceId)) {
      await this.hasSlot(this.env.WORKSPACE_BACKEND);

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

  /** Saves what the provider says of a sandbox that nobody here changed. */
  private found({ id, sessionId, provider }: WorkspaceEntry, state: WorkspaceEntry['state']) {
    this.setState(id, state);
    if (state === 'running') return;
    const event = state === 'stopped' ? 'Sandbox found asleep' : 'Sandbox found deleted';
    logEvent(event, { chat: sessionId, sandbox: id, provider }, state === 'stopped' ? 'info' : 'warn');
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
      if (isGone(current)) return 'expired';
      if (current.state === 'stopped' && atCapacity(this.db, this.env, current.provider, id)) return 'limit';
      writeWorkspace(this.db, { ...current, state: 'running', lastActiveAt: new Date().toISOString() });

      return undefined;
    });
  }

  /** Takes a slot for the entry, correcting a full cap against the provider before refusing. */
  private async claim(entry: WorkspaceEntry): Promise<Refusal | undefined> {
    const refused = this.takeSlot(entry.id);

    return refused === 'limit' && (await this.hasSlot(entry.provider, entry.id)) ? this.takeSlot(entry.id) : refused;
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
      return await resumeWorkspace(this.env, entry, sandboxTtls(this.env, entry.provider).active);
    } finally {
      flight.open--;
      flight.moves++;
    }
  }

  private async inspect(entry: WorkspaceEntry): Promise<State> {
    const flight = this.flight(entry.id);
    const { moves } = flight;
    const live = stateOr(await inspectWorkspace(this.env, entry));

    // A resume turns `stopped` into `running`. One that overlapped this read may have done so since, and writing
    // `stopped` then would give the running sandbox's slot away.
    if (live === 'stopped' && (flight.open > 0 || flight.moves !== moves)) return live;

    this.checked.set(entry.id, { state: live, at: Date.now() });

    const believed = live === 'starting' ? 'running' : live;

    if ((believed === 'running' || believed === 'stopped' || believed === 'deleted') && believed !== entry.state)
      this.found(entry, believed);

    return live;
  }

  private async stateOf(entry: WorkspaceEntry, fresh: boolean): Promise<State> {
    if (isGone(entry)) return 'deleted';

    if (this.waking.has(entry.id)) return 'starting';
    const hit = this.checked.get(entry.id);

    if (!fresh && hit && Date.now() - hit.at < this.env.SANDBOX_STATE_CACHE_MS) return hit.state;

    return this.inspect(entry);
  }

  /** Whether another sandbox may run there. When the stored count says no, it is corrected before that is believed. */
  private async hasSlot(provider: WorkspaceProvider, except?: string): Promise<boolean> {
    if (!atCapacity(this.db, this.env, provider, except)) return true;

    // A sandbox being resumed may still read `stopped`; its resume sets the state when it is done.
    await Promise.all(
      listWorkspaces(this.db)
        .filter(({ id, state, provider: at }) => state === 'running' && !hasOwnLimits(at) && !this.resuming.has(id))
        .map((entry) => this.inspect(entry)),
    );

    return !atCapacity(this.db, this.env, provider, except);
  }

  /**
   * Runs an admission, which counts stored state in one transaction with the intent it writes, so parallel ones can't
   * pass the cap together. A full cap is corrected against the provider first.
   */
  async admit<T>(admission: () => T): Promise<T> {
    await this.hasSlot(this.env.WORKSPACE_BACKEND);

    return admission();
  }

  /** Whether a call that needs the sandbox waits until our own server has room for it. */
  waitsForRoom(workspaceId: string): boolean {
    return this.room.waits(workspaceId);
  }

  /** The state clients see. `fresh` skips the short-lived cache. */
  async state(sessionId: string, workspaceId: string, fresh = false): Promise<State> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (this.room.waits(workspaceId)) return 'waiting';
    if (this.provisioner.isMaking(workspaceId)) return 'starting';
    if (entry) return this.stateOf(entry, fresh);

    // Its first sandbox could not be made, and the next message, tool call or read tries again. At our own server
    // and at Boat that is what waking a sleeping one is like, since a lack of room is what stops one there.
    return hasOwnLimits(this.env.WORKSPACE_BACKEND) && !heldProvisioning(this.db, workspaceId)
      ? 'stopped'
      : 'unreachable';
  }

  /**
   * The sandbox a tool works in, waited for while it is being made, until `signal` aborts. The provider may pause one
   * mid-run between keep-alive ticks, so a stopped one is resumed, within the cap. When our own server has no room, a
   * call with a `signal` waits in line for it; one that nobody could stop asks once. Refuses one that can't run, so a
   * tool says why instead of failing opaquely.
   */
  async binding(sessionId: string, workspaceId: string, signal?: AbortSignal): Promise<Sandbox> {
    const inLine = <T>(attempt: () => Promise<T>, turnedAway: (answer: T) => TurnedAway | undefined) =>
      signal ? this.room.ask({ sessionId, workspaceId }, attempt, turnedAway, signal) : attempt();

    const made = await inLine(() => this.made(sessionId, workspaceId, signal), notMade);

    if (!made.ok) throw new Error(`The sandbox could not be started. ${renderMessage(made.code, made.params)}`);
    const entry = made.value;

    if (isGone(entry)) throw new Error(RESUME_REFUSED.expired);

    if (await this.needsWaking(entry)) {
      const refused = await inLine(() => untilAborted(this.resumeEntry(entry), signal), notWoken);

      if (refused) throw new Error(RESUME_REFUSED[refused]);
    }

    return openSandbox(this.env, entry);
  }

  /** Whether a call to the sandbox must wake it first, or wait until another call has. */
  private async needsWaking(entry: WorkspaceEntry): Promise<boolean> {
    // One that is being woken already reads `running`, and isn't usable yet.
    if (entry.state === 'stopped' || this.waking.has(entry.id) || this.sleeping.has(entry.id)) return true;

    // E2B wakes one by itself on any call. The others refuse the call, and may have put the sandbox to sleep
    // since anybody here looked: a command sent to it then would end as lost.
    if (!hasOwnLimits(entry.provider)) return false;
    const live = await this.inspect(entry);

    return live !== 'running' && live !== 'unreachable';
  }

  /** The sandbox only when the provider says it runs right now, for work that must never wake it. */
  async running(sessionId: string, workspaceId: string): Promise<{ state: State; sandbox?: Sandbox }> {
    const state = await this.state(sessionId, workspaceId, true);
    const { entry } = this.owned(sessionId, workspaceId);

    return entry && state === 'running' ? { state, sandbox: openSandbox(this.env, entry) } : { state };
  }

  /**
   * Client activity, the one path for anything the app opens that needs the sandbox: waits for one still being made,
   * wakes a stopped one under the cap, runs `work` on it, then sets its deadline to the `idle` TTL from now. That comes
   * after the work because the work's own E2B connect leaves a longer default deadline. Never starts a run, waits for
   * room or replaces a deleted sandbox.
   */
  async whileActive<T>(
    sessionId: string,
    workspaceId: string,
    work: (sandbox: Sandbox) => Promise<T>,
    idle: 'idle' | 'spent' = 'idle',
  ): Promise<{ ok: true; value: T } | { ok: false; refused: Refusal }> {
    const made = await this.made(sessionId, workspaceId);

    if (!made.ok) return { ok: false, refused: refusalOf(made.code) };
    const entry = made.value;
    const refused = await this.resumeEntry(entry);

    if (refused) return { ok: false, refused };

    try {
      return { ok: true, value: await work(openSandbox(this.env, entry)) };
    } finally {
      // When this fails the sandbox keeps the deadline it had, and the answer doesn't depend on it. The idle TTL is
      // never shorter than a run's own deadline in practice: both are three keep-alive intervals up to ten minutes.
      await renewWorkspace(this.env, entry, sandboxTtls(this.env, entry.provider)[idle]);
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

    if (!isGone(entry)) await this.inspect(entry);
    changeWorkspace(this.db, entry.id, (now) => ({ ...now, lastActiveAt: new Date().toISOString() }));

    // Read again: the sweep may have claimed it meanwhile, and then its sandbox is being deleted.
    const now = readWorkspace(this.db, entry.id);

    return !now || isGone(now) ? 'expired' : undefined;
  }

  private resumeEntry(entry: WorkspaceEntry): Promise<Refusal | undefined> {
    return this.resuming.run(entry.id, () => this.startResume(entry));
  }

  private async startResume(entry: WorkspaceEntry): Promise<Refusal | undefined> {
    if (isGone(entry)) return 'expired';
    await this.sleeping.get(entry.id);
    const live = await this.inspect(entry);

    if (live === 'deleted') return 'expired';

    // The read may be a moment old: a sandbox that has since stopped and lost its slot must win one again.
    if (live === 'running') return this.claim(entry);

    this.waking.add(entry.id);
    const since = Date.now();

    try {
      const refused = await tracedWake(
        entry.sessionId,
        'resume',
        () => this.wake(entry, live),
        (reason) => reason,
      );

      const about = { chat: entry.sessionId, sandbox: entry.id, provider: entry.provider, ms: Date.now() - since };
      if (!refused) logEvent('Sandbox awake', about);
      // The line for room logs its own waits.
      else if (refused !== 'no_room') logEvent('Sandbox not woken', { ...about, reason: refused }, 'warn');

      return refused;
    } finally {
      this.waking.delete(entry.id);
    }
  }

  private async wake(entry: WorkspaceEntry, live: State): Promise<Refusal | undefined> {
    if (live === 'stopped') {
      if (hasOwnLimits(entry.provider) && !this.room.mayAsk(entry.id)) return 'no_room';

      // Counted toward the cap while starting, so a second resume cannot overshoot it. Refused when the cap is full,
      // or when the sweep claimed the sandbox while this resume was inspecting it.
      const refused = await this.claim(entry);

      if (refused) return refused;
      const failed = await this.resumeAtProvider(entry);

      if (failed?.reason === 'expired') {
        this.found(entry, 'deleted');

        return 'expired';
      }

      if (failed?.reason === 'no_room') {
        this.setState(entry.id, 'stopped');

        return 'no_room';
      }

      if (failed) {
        // The resume may have started it anyway. Keep counting it unless the provider says otherwise.
        await this.inspect({ ...entry, state: 'running' });

        return 'unavailable';
      }
    } else if (live !== 'starting') {
      return 'unavailable';
    }

    const after = stateOr(await waitForWorkspace(this.env, entry));

    this.checked.set(entry.id, { state: after, at: Date.now() });

    if (after === 'deleted') {
      this.found(entry, 'deleted');

      return 'expired';
    }

    return after === 'running' ? undefined : 'unavailable';
  }

  /** A new, empty sandbox for a session whose sandbox was deleted. Retried messages share one replacement. */
  async replace(sessionId: string, oldWorkspaceId: string): Promise<WorkspaceEntry | Refusal> {
    const { entry } = this.owned(sessionId, oldWorkspaceId);

    if (!entry || !isGone(entry)) throw new Error('Workspace is not deleted');

    return this.replacing.run(oldWorkspaceId, async () => {
      const creation = await this.admit(() => admitReplacement(this.db, this.env, sessionId, oldWorkspaceId));

      if (typeof creation === 'string') return creation;
      const made = await this.provisioner.ensure(creation);

      // It was deleted as well, before the chat got it.
      if (made.ok && isGone(made.value)) return this.replace(sessionId, made.value.id);
      if (made.ok) logEvent('Sandbox replaced', { chat: sessionId, sandbox: made.value.id, replaced: oldWorkspaceId });

      return made.ok ? made.value : refusalOf(made.code);
    });
  }

  /** Where a sandbox made from this one's files would be. Undefined when none can be. */
  copiesAt(workspaceId: string): WorkspaceProvider | undefined {
    const entry = readWorkspace(this.db, workspaceId);

    return entry && canCopy(entry.provider) ? entry.provider : undefined;
  }

  /**
   * Makes a sandbox for a new chat with every file of another chat's, which must be awake. `prepare` sets it up before it
   * counts as made. It doesn't wait for room: the chat that asks holds some itself, and several that wait for each other
   * would never get any. The caller writes the row, or gives it back with `discard`. After any refusal there is certainly
   * no copy; `unknown` says that there may be one.
   */
  async copy(
    from: Place,
    { sessionId, workspaceId }: Pick<SessionCreation, 'sessionId' | 'workspaceId'>,
    { prepare, signal }: { prepare: (sandbox: Sandbox) => Promise<void>; signal: AbortSignal },
  ): Promise<WorkspaceEntry | Refusal | 'unknown'> {
    const { entry } = this.owned(from.sessionId, from.workspaceId);

    if (!entry || isGone(entry)) return 'expired';
    if (!this.room.mayAsk(workspaceId)) return 'no_room';
    const { provider } = entry;
    const request = { to: workspaceId, chat: sessionId, installationId: installationId(this.db) };
    const since = Date.now();
    const lastActiveAt = new Date().toISOString();
    const copy = {
      id: workspaceId,
      sessionId,
      provider,
      sandboxId: workspaceId,
      state: 'running',
      lastActiveAt,
    } as const;
    // The provider remembers the ID of one it deleted, so a late copy doesn't come after this.
    const givenBack = async () => ((await this.discard(copy)) ? 'unavailable' : 'unknown');

    const failed = await tracedWake(
      from.sessionId,
      'copy',
      () => copyWorkspace(this.env, entry, request, signal),
      (error) => error?.reason,
    );

    if (failed?.reason === 'no_room') return 'no_room';
    if (failed) return madeNothing(failed) ? 'unavailable' : givenBack();

    try {
      await untilAborted(prepare(openSandbox(this.env, copy)), signal);
    } catch (error) {
      if (!signal.aborted)
        logFault('A copied sandbox could not be set up', error, { chat: sessionId, sandbox: workspaceId });

      return givenBack();
    }

    logEvent('Sandbox made', {
      chat: sessionId,
      sandbox: workspaceId,
      provider,
      copyOf: entry.id,
      ms: Date.now() - since,
    });

    return copy;
  }

  /** Deletes a copy that got no row, and returns whether it is gone. The sweep deletes one this can't reach. */
  async discard(copy: WorkspaceEntry): Promise<boolean> {
    return !((await deleteWorkspace(this.env, copy)) instanceof WorkspaceError);
  }

  /** Puts a running sandbox to sleep that nobody needs now. If that fails, its deadline does it later. */
  async sleep(sessionId: string, workspaceId: string): Promise<void> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (entry?.state !== 'running' || this.resuming.has(entry.id) || this.sleeping.has(entry.id)) return;

    const slept = sleepWorkspace(this.env, entry).then(async (failed) => {
      this.sleeping.delete(entry.id);
      if (!(failed instanceof WorkspaceError)) await this.inspect(entry);
    });

    this.sleeping.set(entry.id, slept);
    await slept;
  }

  /**
   * One keep-alive step. `active` pushes the auto-stop deadline out and counts as activity. `finished` shortens it
   * to the idle TTL so the sandbox stops soon after the run and frees its slot, and `spent` to the shorter one of a
   * sandbox that probably nobody needs again.
   * Returns the live state when the sandbox turns out to be stopped or deleted; any other failure throws for retry.
   * E2B pauses a sandbox at its plan's limit even mid-run, keeping its processes, so an active run resumes it instead
   * of renewing it. One seen stopped gave its slot up, so it comes back as any resume does, within the cap; a full cap
   * is a failure, and the next tick tries again. When our own server has no room, this waits in line for it like a tool
   * call, while `isNeeded`; one that waited for too long gets a new place with the next tick. A first sandbox without a
   * row reads `starting`: it has its own deadline once it is made, and a tick never tries again to make one.
   */
  async keepAlive(
    sessionId: string,
    workspaceId: string,
    mode: 'active' | 'finished' | 'spent',
    isNeeded: () => boolean,
    signal: AbortSignal,
  ): Promise<State> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (!entry || this.provisioner.isMaking(workspaceId)) return 'starting';

    if (isGone(entry)) return 'deleted';
    const active = mode === 'active';

    const wakeInLine = async (): Promise<State> => {
      const refused = await this.room.ask(
        { sessionId, workspaceId },
        async () => (isNeeded() ? untilAborted(this.resumeEntry(entry), signal) : 'unneeded'),
        notWoken,
        signal,
      );

      if (!refused) return 'running';
      if (refused === 'unneeded') return 'stopped';
      if (refused === 'expired') return 'deleted';
      throw new Error('Keep-alive failed');
    };

    if (active && entry.state === 'stopped') return wakeInLine();

    const failed = active
      ? await this.resumeAtProvider(entry)
      : await renewWorkspace(
          this.env,
          entry,
          sandboxTtls(this.env, entry.provider)[mode === 'spent' ? 'spent' : 'idle'],
        );

    if (failed) {
      const live = await this.inspect(entry);

      if (live === 'deleted' || (live === 'stopped' && !active)) return live;
      if (failed.reason === 'no_room') return wakeInLine();
      throw new Error('Keep-alive failed');
    }

    if (active && this.takeSlot(entry.id) === 'expired') return 'deleted';

    return 'running';
  }
}
