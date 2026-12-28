import type { WorkspaceWait } from '@cloud-swe/protocol';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { oneAtATime, singleFlight, untilAborted } from '../lib/concurrency.ts';
import { failure, logEvent, logFault, renderMessage, type Result, success } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import {
  isOwnTrouble,
  isShortage,
  type Refusal,
  refusalOf,
  refusedBy,
  shortageOf,
  WORKSPACE_API_ERROR,
  WorkspaceError,
} from './errors.ts';
import {
  copyWorkspace,
  deleteCopy,
  hasSpareStart,
  inspectWorkspace,
  openSandbox,
  providerPolicy,
  renewWorkspace,
  resumeWorkspace,
  type Sandbox,
  sleepWorkspace,
  waitForWorkspace,
} from './index.ts';
import type { WorkspaceState as State } from './provider.ts';
import { admitReplacement, type FirstSandbox, Provisioner, type Users } from './provision.ts';
import { type Place, RoomLine, type TurnedAway } from './room.ts';
import { OUTAGE_TTL_SECONDS, sandboxTtls } from './settings.ts';
import {
  changeWorkspace,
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
} from './store.ts';

const RESUME_REFUSED = {
  expired: 'The session workspace was deleted or its saved disk expired',
  refused: 'The session workspace is stopped, and the sandbox service refused to resume it',
  unavailable: 'The session workspace is stopped and could not be resumed; try again',
  not_ready: 'The session workspace was resumed but is not ready yet; try again',
} as const;

function resumeRefused(refused: Refusal): string {
  if (isShortage(refused))
    return `The session workspace is stopped, and it could not be resumed. ${renderMessage(WORKSPACE_API_ERROR[refused])}`;

  return RESUME_REFUSED[refused];
}

type NewPlace = Pick<SessionCreation, 'sessionId' | 'workspaceId'>;
type CopyOptions = { prepare: (sandbox: Sandbox) => Promise<void>; signal: AbortSignal };

/** Whether waiting in line for room may still wake a sandbox that was refused, or make one. */
function notWoken(refused: Refusal | undefined) {
  if (refused === 'not_ready') return 'uncertain';

  return refused === 'unavailable' || isShortage(refused) ? refused : undefined;
}

function notMade(made: Result<WorkspaceEntry>) {
  if (made.ok) return undefined;

  if (made.code === 'sandbox_creation_unconfirmed' || made.code === 'sandbox_not_ready') return 'uncertain';

  return made.code === 'sandbox_unreachable' ? 'unavailable' : shortageOf(made.code);
}

/** An unanswered look says nothing about the sandbox. */
const stateOr = (answer: State | WorkspaceError): State => (answer instanceof WorkspaceError ? 'unreachable' : answer);

/**
 * Stored `running` means that the sandbox is on, or that the provider has not yet told us it stopped. Providers auto-stop
 * silently, so the stored state can be stale. Whenever it matters (a read of the state, a resume, a tool call), the live
 * state is inspected and the stored one corrected.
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
  private readonly copying = singleFlight<WorkspaceEntry | Refusal | 'unknown'>();
  // Provider resumes of each sandbox: how many are in flight, and a count that moves when one starts or ends, or this server has
  // put it to sleep.
  private readonly flights = new Map<string, { open: number; moves: number }>();
  // The look at each sandbox that is going on, with the count above as it began.
  private readonly looks = new Map<string, { moves: number; state: Promise<State> }>();
  // A line for each provider: one that is out of order must not hold up the chats at another.
  private readonly rooms: Record<WorkspaceProvider, RoomLine>;
  private readonly inTurn = oneAtATime();
  // When the app last read each sandbox. Whoever reads probably reads on.
  private readonly readAt = new Map<string, number>();
  // When each falls asleep, as this server last told the provider.
  private readonly deadlines = new Map<string, number>();
  // Those that went back to an older save, until one of the tries to start them works: each loss is told once.
  private readonly lost = new Set<string>();
  private readonly provisioner: Provisioner;
  private readonly first: FirstSandbox;
  private readonly users: Users;
  private readonly db: StateDb;
  private readonly env: Env;

  constructor(db: StateDb, env: Env, first: FirstSandbox, users: Users) {
    this.db = db;
    this.env = env;
    this.first = first;
    this.users = users;

    const room = (provider: WorkspaceProvider) =>
      new RoomLine({
        retryMs: env.ROOM_RETRY_MS,
        ...providerPolicy(provider).room(env),
        changed: first.changed,
        outage: () => void this.keepAwake(provider),
      });

    this.rooms = { boat: room('boat'), docker: room('docker'), instabox: room('instabox') };

    this.provisioner = new Provisioner(
      db,
      env,
      {
        ...first,
        starts: users.starts,
        prepare: (creation, sandbox) => {
          // It was made a moment ago, so whoever looks next needn't wait for the provider to say that it runs.
          this.checked.set(sandbox.id, { state: 'running', at: Date.now() });

          return first.prepare(creation, sandbox);
        },
      },
      this.rooms,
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

  /** Starts making a chat's first sandbox in the background, unless it was made or is being made. */
  start(creation: SessionCreation) {
    if (!this.isMade(readWorkspace(this.db, creation.workspaceId))) void this.provisioner.make(creation);
  }

  /** Whether nothing is left to do for the sandbox to be there and set up. One that is gone gets no set-up any more. */
  private isMade(entry: WorkspaceEntry | undefined): entry is WorkspaceEntry {
    if (!entry || this.provisioner.isMaking(entry.id)) return false;

    return isGone(entry) || !heldProvisioning(this.db, entry.id);
  }

  /**
   * Goes on with the first sandboxes a stop of the server cut short. A replacement waits for the next message, as ever.
   * Either may have been asked for just before the stop.
   */
  recover() {
    for (const workspaceId of unanswered(this.db)) this.provisioner.mayLand(workspaceId);

    for (const creation of unfinishedCreations(this.db)) void this.provisioner.make(creation);
  }

  /** Once no chat's first sandbox is being made, and no copy of one. */
  async idle(): Promise<void> {
    await Promise.all([this.provisioner.idle(), this.copying.settled()]);
  }

  /**
   * The session's sandbox for work that can't do without it. A first one still being made is waited for, until `signal`
   * aborts, and one that could not be made is tried again. `isSpare` as for `resumeEntry`.
   */
  private async made(
    sessionId: string,
    workspaceId: string,
    isSpare: boolean,
    signal?: AbortSignal,
  ): Promise<Result<WorkspaceEntry>> {
    const { creation, entry } = this.owned(sessionId, workspaceId);
    const isMaking = this.provisioner.isMaking(workspaceId);

    if (this.isMade(entry)) return success(entry);

    if (
      isSpare &&
      !isMaking &&
      !(await hasSpareStart(
        this.env,
        heldProvisioning(this.db, workspaceId)?.provider ?? this.env.WORKSPACE_BACKEND,
        'creates',
      ))
    )
      return failure(WORKSPACE_API_ERROR.no_starts);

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
   * Stores the sandbox as running, and that it was used now. `expired` when the sweep has claimed it: it is being deleted,
   * so nothing may resume or use it.
   */
  private claim(id: string): 'expired' | undefined {
    changeWorkspace(this.db, id, (now) => ({ ...now, state: 'running', lastActiveAt: new Date().toISOString() }));
    const now = readWorkspace(this.db, id);

    return !now || isGone(now) ? 'expired' : undefined;
  }

  /** How long the sandboxes at a provider stay awake. While it has no machines, one that sleeps would not wake. */
  private ttls(provider: WorkspaceProvider) {
    const ttls = sandboxTtls(this.env, provider);

    if (!this.rooms[provider].isOutage()) return ttls;

    return {
      ...ttls,
      active: Math.max(ttls.active, OUTAGE_TTL_SECONDS),
      idle: Math.max(ttls.idle, OUTAGE_TTL_SECONDS),
      spent: Math.max(ttls.spent, OUTAGE_TTL_SECONDS),
    };
  }

  /**
   * Sets how long an awake sandbox stays so from now, by what its chats do at the moment it is set. Whatever changes that
   * asks again, and takes its turn, so an older answer never comes last. It is meant for one that is awake: only our own
   * server wakes one with it, when it fell asleep a moment ago and there is room.
   */
  private setDeadline(entry: WorkspaceEntry): Promise<WorkspaceError | void> {
    return this.inTurn(entry.id, async () => {
      const use = this.users.use(entry.sessionId);
      const ttls = this.ttls(entry.provider);
      const readFor = ttls.idle - Math.floor((Date.now() - (this.readAt.get(entry.id) ?? 0)) / 1000);

      // No longer than its run needs while there is one: until then our own server never puts it to sleep for another.
      // The end of the run sets it again.
      const ttl = use === 'active' ? ttls.active : Math.max(ttls[use], readFor);
      const failed = await renewWorkspace(this.env, entry, ttl, use === 'active');
      if (failed) return failed;
      this.deadlines.set(entry.id, Date.now() + ttl * 1000);
      // Nothing is told of the time while work pushes it out.
      if (use !== 'active') this.first.changed(entry.sessionId);

      return undefined;
    });
  }

  /** Called once as an outage begins: every sandbox that is awake there stays so for longer. */
  private async keepAwake(provider: WorkspaceProvider) {
    const awake = listWorkspaces(this.db).filter((entry) => entry.provider === provider && entry.state === 'running');

    await Promise.all(
      awake.map(async (entry) => {
        if ((await this.inspect(entry)) === 'running') await this.setDeadline(entry);
      }),
    );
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
      const ttl = this.ttls(entry.provider).active;
      const failed = await resumeWorkspace(this.env, entry, ttl, {
        aside: (wait) => this.rooms[entry.provider].aside(entry.id, wait),
        goesBack: (savedAt) => {
          if (this.lost.has(entry.id)) return;
          this.lost.add(entry.id);
          const about = { chat: entry.sessionId, sandbox: entry.id, provider: entry.provider, saved: savedAt };
          logEvent('Sandbox goes back to its last save', about, 'warn');
          this.users.goesBack(entry.sessionId, savedAt);
        },
      });

      if (!failed) {
        this.lost.delete(entry.id);
        this.deadlines.set(entry.id, Date.now() + ttl * 1000);
      }

      return failed;
    } finally {
      flight.open--;
      flight.moves++;
    }
  }

  /**
   * Asks the provider how a sandbox stands. Who asks while a look is going on shares it, as the calls of one answer do,
   * unless this server has begun to wake it or put it to sleep since.
   */
  private inspect(entry: WorkspaceEntry): Promise<State> {
    const { open, moves } = this.flight(entry.id);
    const going = this.looks.get(entry.id);

    if (going && open === 0 && going.moves === moves) return going.state;

    const look = {
      moves,
      state: this.look(entry).finally(() => {
        if (this.looks.get(entry.id) === look) this.looks.delete(entry.id);
      }),
    };

    this.looks.set(entry.id, look);

    return look.state;
  }

  private async look(entry: WorkspaceEntry): Promise<State> {
    const flight = this.flight(entry.id);
    const { moves } = flight;
    const live = stateOr(await inspectWorkspace(this.env, entry));

    // A resume turns `stopped` into `running`. One that overlapped this read may have done so since.
    if (live === 'stopped' && (flight.open > 0 || flight.moves !== moves)) return live;

    if (live === 'running' || live === 'stopped') this.rooms[entry.provider].saw(entry.id, live);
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

  /** What a call that needs the sandbox waits for, if the sandbox can't start yet. */
  waitOf(workspaceId: string): WorkspaceWait | undefined {
    return Object.values(this.rooms)
      .values()
      .map((room) => room.waitOf(workspaceId))
      .find((wait) => wait !== undefined);
  }

  /** When an awake sandbox falls asleep, unless work in it keeps pushing that out. */
  sleepsAt(sessionId: string, workspaceId: string): string | undefined {
    const deadline = this.deadlines.get(workspaceId);
    if (deadline === undefined || this.users.use(sessionId) === 'active') return undefined;

    return new Date(deadline).toISOString();
  }

  /** The state clients see. `fresh` skips the short-lived cache. */
  async state(sessionId: string, workspaceId: string, fresh = false): Promise<State> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (this.waitOf(workspaceId)) return 'waiting';
    if (this.provisioner.isMaking(workspaceId)) return 'starting';
    if (entry) return this.stateOf(entry, fresh);

    // Its first sandbox could not be made, and the next message, tool call or read tries again. After a clear refusal
    // that is what waking a sleeping one is like.
    return heldProvisioning(this.db, workspaceId) ? 'unreachable' : 'stopped';
  }

  /**
   * The sandbox a tool works in, waited for while it is being made, until `signal` aborts. The provider may pause one
   * mid-run between keep-alive ticks, so a stopped one is resumed. When the provider has no room, a
   * call with a `signal` waits in line for it; one that nobody could stop asks once, and never for one of the last starts.
   * Refuses one that can't run, so a tool says why instead of failing opaquely.
   */
  async binding(sessionId: string, workspaceId: string, signal?: AbortSignal): Promise<Sandbox> {
    const { entry: known } = this.owned(sessionId, workspaceId);

    const provider = known?.provider ?? heldProvisioning(this.db, workspaceId)?.provider ?? this.env.WORKSPACE_BACKEND;
    const inLine = <T>(attempt: () => Promise<T>, turnedAway: (answer: T) => TurnedAway | undefined) =>
      signal ? this.rooms[provider].ask({ sessionId, workspaceId }, attempt, turnedAway, { signal }) : attempt();

    const made = await inLine(() => this.made(sessionId, workspaceId, !signal, signal), notMade);

    if (!made.ok) throw new Error(`The sandbox could not be started. ${renderMessage(made.code, made.params)}`);
    const entry = made.value;

    if (isGone(entry)) throw new Error(RESUME_REFUSED.expired);

    if (await this.needsWaking(entry)) {
      const refused = await inLine(() => untilAborted(this.resumeEntry(entry, !signal), signal), notWoken);

      if (refused) throw new Error(resumeRefused(refused));
    }

    return openSandbox(this.env, entry);
  }

  /** Whether a call to the sandbox must wake it first, or wait until another call has. */
  private async needsWaking(entry: WorkspaceEntry): Promise<boolean> {
    // One that is being woken already reads `running`, and isn't usable yet.
    if (entry.state === 'stopped' || this.waking.has(entry.id) || this.sleeping.has(entry.id)) return true;

    // The provider refuses a call to one that sleeps, and may have put it to sleep since anybody here looked: a command
    // sent to it then would end as lost.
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
   * Work in a sandbox outside a run of its chat: what the app opens, or what the agent that made the chat takes from it. `isSpare`
   * as for `resumeEntry`.
   * Waits for one still being made, wakes a stopped one, runs `work` on it, then sets its deadline. Never starts a run, waits for room or replaces a deleted sandbox.
   */
  async whileActive<T>(
    sessionId: string,
    workspaceId: string,
    work: (sandbox: Sandbox) => Promise<T>,
    isSpare = true,
  ): Promise<{ ok: true; value: T } | { ok: false; refused: Refusal }> {
    const made = await this.made(sessionId, workspaceId, isSpare);

    if (!made.ok) return { ok: false, refused: refusalOf(made.code) };
    const entry = made.value;
    const refused = await this.resumeEntry(entry, isSpare);

    if (refused) return { ok: false, refused };

    try {
      return { ok: true, value: await work(openSandbox(this.env, entry)) };
    } finally {
      if (isSpare) this.readAt.set(entry.id, Date.now());
      // When this fails the sandbox keeps the deadline it had, and the answer doesn't depend on it.
      await this.setDeadline(entry);
    }
  }

  /**
   * Whether a message can be taken: undefined, or why not. Looks at the sandbox and counts as activity, so the sweep
   * leaves it, but wakes nothing: a stopped sandbox sleeps on until a tool needs it (`binding`). A first one
   * that isn't there yet is begun, and whatever needs the sandbox waits by itself.
   */
  async ready(sessionId: string, workspaceId: string): Promise<Refusal | undefined> {
    const { creation, entry } = this.owned(sessionId, workspaceId);

    if (!this.isMade(entry)) {
      this.start(creation);

      return undefined;
    }

    if (!isGone(entry)) await this.inspect(entry);
    changeWorkspace(this.db, entry.id, (now) => ({ ...now, lastActiveAt: new Date().toISOString() }));

    // Read again: the sweep may have claimed it meanwhile, and then its sandbox is being deleted.
    const now = readWorkspace(this.db, entry.id);

    return !now || isGone(now) ? 'expired' : undefined;
  }

  /** `isSpare`: no person asked for it, so it gets none of the last starts. */
  private resumeEntry(entry: WorkspaceEntry, isSpare: boolean): Promise<Refusal | undefined> {
    return this.resuming.run(entry.id, () => this.startResume(entry, isSpare));
  }

  private async startResume(entry: WorkspaceEntry, isSpare: boolean): Promise<Refusal | undefined> {
    if (isGone(entry)) return 'expired';
    await this.sleeping.get(entry.id);
    const live = await this.inspect(entry);

    if (live === 'deleted') return 'expired';

    if (live === 'running') return this.claim(entry.id);

    this.waking.add(entry.id);
    const since = Date.now();

    try {
      const refused = await tracedWake(
        entry.sessionId,
        'resume',
        () => this.wake(entry, live, isSpare),
        (reason) => reason,
      );

      const about = { chat: entry.sessionId, sandbox: entry.id, provider: entry.provider, ms: Date.now() - since };
      if (!refused) logEvent('Sandbox awake', about);
      // The line for room logs its own waits.
      else if (!isShortage(refused)) logEvent('Sandbox not woken', { ...about, reason: refused }, 'warn');

      return refused;
    } finally {
      this.waking.delete(entry.id);
    }
  }

  private async wake(entry: WorkspaceEntry, live: State, isSpare: boolean): Promise<Refusal | undefined> {
    const room = this.rooms[entry.provider];

    if (live === 'stopped') {
      if (room.rests(entry.id)) return 'not_ready';

      // The last starts are kept for what a person asks for. This is asked first: from the next look at the line on, nothing
      // may come before the start.
      if (isSpare && !room.blocked(entry.id) && !(await hasSpareStart(this.env, entry.provider, 'wakes')))
        return 'no_starts';
      const blocked = room.blocked(entry.id);

      if (blocked) return blocked;

      // The sweep may have claimed it while this resume was inspecting it.
      if (this.claim(entry.id)) return 'expired';
      this.users.starts(entry.sessionId);
      const failed = await this.resumeAtProvider(entry);
      room.heard(entry.id, failed ?? undefined);

      if (failed?.reason === 'expired') {
        this.found(entry, 'deleted');

        return 'expired';
      }

      if (failed && isShortage(failed.reason)) this.setState(entry.id, 'stopped');
      // The resume may have started it anyway, unless the provider says otherwise.
      else if (failed) await this.inspect({ ...entry, state: 'running' });

      if (failed) return refusedBy(failed);
    } else if (live !== 'starting') {
      return 'unavailable';
    }

    const answer = await room.untilUp(entry.id, () => waitForWorkspace(this.env, entry));
    const after = stateOr(answer);

    this.checked.set(entry.id, { state: after, at: Date.now() });

    if (after === 'deleted') {
      this.found(entry, 'deleted');

      return 'expired';
    }

    if (after === 'running') return undefined;

    return answer instanceof WorkspaceError && !isOwnTrouble(answer) ? refusedBy(answer) : 'not_ready';
  }

  /** A new, empty sandbox for a session whose sandbox was deleted. Retried messages share one replacement. */
  async replace(sessionId: string, oldWorkspaceId: string): Promise<WorkspaceEntry | Refusal> {
    const { entry } = this.owned(sessionId, oldWorkspaceId);

    if (!entry || !isGone(entry)) throw new Error('Workspace is not deleted');

    return this.replacing.run(oldWorkspaceId, async () => {
      const creation = admitReplacement(this.db, this.env, sessionId, oldWorkspaceId);

      if (!creation) return 'unavailable';
      const made = await this.provisioner.ensure(creation);

      // It was deleted as well, before the chat got it.
      if (made.ok && isGone(made.value)) return this.replace(sessionId, made.value.id);
      if (made.ok) logEvent('Sandbox replaced', { chat: sessionId, sandbox: made.value.id, replaced: oldWorkspaceId });

      return made.ok ? made.value : refusalOf(made.code);
    });
  }

  /**
   * Makes a sandbox for a new chat with every file of another chat's, which must be awake. `prepare` sets it up before it
   * counts as made. It doesn't wait for room: the chat that asks holds some itself, and several that wait for each other
   * would never get any. The caller writes the row, or gives it back with `discard`. After any refusal this made certainly
   * no copy; `unknown` says that there may be one. A stop throws at once, and what was made by then is given back later.
   */
  async copy(from: Place, to: NewPlace, options: CopyOptions): Promise<WorkspaceEntry | Refusal | 'unknown'> {
    const { signal } = options;
    const made = this.copying.run(to.workspaceId, () => this.makeCopy(from, to, options));

    try {
      return await untilAborted(made, signal);
    } catch (error) {
      if (!signal.aborted) throw error;

      const givenBack = async () => {
        const copy = await made.catch(() => 'unknown' as const);

        return typeof copy === 'string' || (await this.discard(copy)) ? 'unavailable' : 'unknown';
      };

      void this.copying.run(`${to.workspaceId} given back`, givenBack);
      throw signal.reason;
    }
  }

  private async makeCopy(
    from: Place,
    { sessionId, workspaceId }: NewPlace,
    { prepare, signal }: CopyOptions,
  ): Promise<WorkspaceEntry | Refusal | 'unknown'> {
    const { entry } = this.owned(from.sessionId, from.workspaceId);

    if (!entry || isGone(entry)) return 'expired';
    const { provider } = entry;
    const place = { id: workspaceId, sessionId, provider };
    const blocked = this.rooms[provider].blocked(workspaceId);

    if (blocked) {
      // A try before a restart may have made one, in which nothing runs. If it can't be deleted now, the sweep does it.
      await this.discard(place);

      return blocked;
    }

    const heard = (failed?: WorkspaceError) => this.rooms[provider].heard(workspaceId, failed);
    const request = { to: workspaceId, chat: sessionId, installationId: installationId(this.db), heard };
    const without = async (why: Refusal) => ((await this.discard(place)) ? why : 'unknown');
    const since = Date.now();
    const lastActiveAt = new Date().toISOString();

    const made = await tracedWake(
      from.sessionId,
      'copy',
      () => copyWorkspace(this.env, entry, request, signal),
      (result) => (result instanceof WorkspaceError ? result.reason : undefined),
    );

    if (made instanceof WorkspaceError) {
      const why = await without(isShortage(made.reason) ? made.reason : 'unavailable');

      // One may still appear.
      return made.reason === 'uncertain' ? 'unknown' : why;
    }

    const copy = { ...place, sandboxId: made, state: 'running', lastActiveAt } as const;

    try {
      await untilAborted(prepare(openSandbox(this.env, copy)), signal);
    } catch (error) {
      if (!signal.aborted)
        logFault('A copied sandbox could not be set up', error, { chat: sessionId, sandbox: workspaceId });

      return without('unavailable');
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
  async discard(copy: Pick<WorkspaceEntry, 'id' | 'sessionId' | 'provider'>): Promise<boolean> {
    return !((await deleteCopy(this.env, copy)) instanceof WorkspaceError);
  }

  /** Puts a running sandbox to sleep that nobody needs now. If that fails, its deadline does it later. */
  async sleep(sessionId: string, workspaceId: string): Promise<void> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (entry?.state !== 'running' || this.resuming.has(entry.id) || this.sleeping.has(entry.id)) return;

    const slept = sleepWorkspace(this.env, entry).then(async (failed) => {
      this.sleeping.delete(entry.id);
      // A look from before says nothing any more.
      this.flight(entry.id).moves++;
      if (!(failed instanceof WorkspaceError)) await this.inspect(entry);
    });

    this.sleeping.set(entry.id, slept);
    await slept;
  }

  /**
   * One keep-alive step, which sets the sandbox's deadline. That of an `active` chat counts as activity.
   * Returns the live state when the sandbox turns out to be stopped or deleted; any other failure throws for retry.
   * A sandbox can stop even mid-run, so an active run then resumes it instead of renewing it. When the provider can't
   * start it, this waits in line like a tool call, while `isNeeded`; one that waited for too long gets a new place with
   * the next tick. A first sandbox without a row reads `starting`: it has its own deadline once it is made, and a tick
   * never tries again to make one.
   */
  async keepAlive(
    sessionId: string,
    workspaceId: string,
    active: boolean,
    isNeeded: () => boolean,
    signal: AbortSignal,
  ): Promise<State> {
    const { entry } = this.owned(sessionId, workspaceId);

    if (!entry || this.provisioner.isMaking(workspaceId)) return 'starting';

    if (isGone(entry)) return 'deleted';

    const wakeInLine = async (): Promise<State> => {
      const refused = await this.rooms[entry.provider].ask(
        { sessionId, workspaceId },
        () => untilAborted(this.resumeEntry(entry, false), signal),
        notWoken,
        { signal, unneeded: () => (isNeeded() ? undefined : 'unneeded') },
      );

      if (!refused) return 'running';
      if (refused === 'unneeded') return 'stopped';
      if (refused === 'expired') return 'deleted';
      throw new Error('Keep-alive failed');
    };

    // A wake may find no room, which is for the line to know.
    if (active) {
      const live = entry.state === 'stopped' ? 'stopped' : await this.inspect(entry);

      if (live === 'stopped') return wakeInLine();
      if (live === 'unreachable') throw new Error('Keep-alive failed');
    }

    const failed = await this.setDeadline(entry);

    if (failed) {
      const live = await this.inspect(entry);

      if (live === 'deleted' || (live === 'stopped' && !active)) return live;
      if (active && live === 'stopped') return wakeInLine();
      throw new Error('Keep-alive failed');
    }

    if (active && this.claim(entry.id)) return 'deleted';

    return 'running';
  }
}
