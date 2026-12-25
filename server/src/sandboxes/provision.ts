import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { singleFlight } from '../lib/concurrency.ts';
import { failure, logEvent, logFault, type Result, success } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { isOwnTrouble, madeNothing, shortageOf, WORKSPACE_API_ERROR, WorkspaceError } from './errors.ts';
import {
  createWorkspace,
  deleteWorkspace,
  findWorkspace,
  openSandbox,
  resumeWorkspace,
  type Sandbox,
  waitForWorkspace,
} from './index.ts';
import type { RoomLine } from './room.ts';
import { sandboxTtls } from './settings.ts';
import {
  adoptWorkspace,
  hasOwnLimits,
  holdProvisioning,
  heldProvisioning,
  type Hold,
  installationId,
  readReplacement,
  readWorkspace,
  releaseProvisioning,
  runningCount,
  sessionCreation,
  SessionCreation,
  WorkspaceEntry,
  type WorkspaceProvider,
  writeReplacement,
} from './store.ts';

const idsOf = ({ sessionId, workspaceId }: SessionCreation) => ({ chat: sessionId, sandbox: workspaceId });

/**
 * Whether one more sandbox at `provider` would be over MAX_SANDBOXES, by stored state only, so it costs no provider call.
 * Our own server and Boat decide by themselves, when they are asked.
 */
export const atCapacity = (
  db: StateDb,
  env: Pick<Env, 'MAX_SANDBOXES'>,
  provider: WorkspaceProvider,
  except?: string,
): boolean => !hasOwnLimits(provider) && runningCount(db, except) >= env.MAX_SANDBOXES;

export const newCreation = (
  intent: Pick<z.input<typeof SessionCreation>, 'request' | 'template' | 'model'>,
  sessionId: string,
  workspaceId: string = crypto.randomUUID(),
) =>
  SessionCreation.parse({
    ...intent,
    sessionId,
    workspaceId,
    createdAt: new Date().toISOString(),
  });

/**
 * Records the intent for a new sandbox that replaces a deleted one, or returns the one already recorded. The intent is
 * keyed by the deleted workspace, so retried messages share one replacement. It is checked against the cap like a creation.
 */
export function admitReplacement(
  db: StateDb,
  env: Pick<Env, 'MAX_SANDBOXES' | 'WORKSPACE_BACKEND'>,
  sessionId: string,
  oldWorkspaceId: string,
): SessionCreation | 'limit' | 'unavailable' {
  return db.transaction(() => {
    const stored = readReplacement(db, oldWorkspaceId);

    if (stored) return stored;

    if (atCapacity(db, env, env.WORKSPACE_BACKEND)) return 'limit';
    const original = sessionCreation(db, sessionId);

    if (!original) return 'unavailable';
    const creation = newCreation(original, sessionId);
    writeReplacement(db, oldWorkspaceId, creation, env.WORKSPACE_BACKEND);

    return creation;
  });
}

/** What a chat does around its first sandbox. The sessions, which are made after the sandboxes' owner, provide it. */
export type FirstSandbox = {
  /** Sets the new sandbox up, before anything else gets to use it. Called once for each. */
  prepare: (creation: SessionCreation, sandbox: Sandbox) => Promise<void>;
  /** What the chat's clients see of its sandbox changed. */
  changed: (sessionId: string) => void;
};

type Provisioned = Result<{ workspace: WorkspaceEntry; existed: boolean }>;

/** Makes admitted sandboxes: a chat's first one in the background, shared by everyone who needs it. */
export class Provisioner {
  private readonly db: StateDb;
  private readonly env: Env;
  private readonly first: FirstSandbox;
  private readonly rooms: Record<WorkspaceProvider, RoomLine>;
  // E2B has no idempotency key on create, and its list takes up to about half a second to show a new sandbox (measured).
  // So everyone who needs a chat's first sandbox shares one lookup and create, kept until the sandbox is set up.
  private readonly making = singleFlight<Result<WorkspaceEntry>>();
  // By workspace ID, until when a create that got no clear answer may still turn up at the provider.
  private readonly landing = new Map<string, number>();

  constructor(db: StateDb, env: Env, first: FirstSandbox, rooms: Record<WorkspaceProvider, RoomLine>) {
    this.db = db;
    this.env = env;
    this.first = first;
    this.rooms = rooms;
  }

  /** Whether a chat's first sandbox is being made or set up now. */
  isMaking(workspaceId: string): boolean {
    return this.making.has(workspaceId);
  }

  /** Once no first sandbox is being made. */
  idle(): Promise<void> {
    return this.making.settled();
  }

  /**
   * Makes a chat's first sandbox and sets it up, or joins the attempt under way. It never rejects: a failure is an
   * answer, since a chat's creation doesn't wait for it.
   */
  make(creation: SessionCreation): Promise<Result<WorkspaceEntry>> {
    const { workspaceId, sessionId } = creation;
    const joined = this.isMaking(workspaceId);
    const made = this.making.run(workspaceId, () => this.makeFirst(creation));

    if (!joined) void made.then(() => this.first.changed(sessionId));

    return made;
  }

  /**
   * A create for this sandbox may be on its way with nobody to hear the answer. Looking for it too early would find
   * nothing and make a second one, so the next attempt first gives it time to show up.
   */
  mayLand(workspaceId: string) {
    this.landing.set(workspaceId, Date.now() + this.env.SANDBOX_LANDING_MS);
  }

  private async makeFirst(creation: SessionCreation): Promise<Result<WorkspaceEntry>> {
    try {
      const provisioned = await this.provision(creation);

      if (!provisioned.ok) {
        // The chat shows it only once something needs the sandbox. The line for room logs its own waits.
        if (!shortageOf(provisioned.code))
          logEvent('Sandbox not made', { ...idsOf(creation), reason: provisioned.code }, 'warn');

        return provisioned;
      }

      const { workspace, existed } = provisioned.value;

      if (existed) return success(workspace);

      await this.first.prepare(creation, openSandbox(this.env, workspace));

      return success(workspace);
    } catch (error) {
      logFault('Sandbox creation failed', error, idsOf(creation));

      return failure('internal_error');
    }
  }

  /** Makes sure a replacement's sandbox exists and runs. Safe to repeat for the same creation. */
  async ensure(creation: SessionCreation): Promise<Result<WorkspaceEntry>> {
    const provisioned = await this.provision(creation);

    if (!provisioned.ok) return provisioned;
    const { workspace, existed } = provisioned.value;
    const state = await waitForWorkspace(this.env, workspace);

    if (state instanceof WorkspaceError) return failure(WORKSPACE_API_ERROR[state.reason]);

    // A retry may find its sandbox stopped since; that is a session state, not a failure.
    return state === 'running' || (existed && (state === 'stopped' || state === 'deleted'))
      ? success(workspace)
      : failure('sandbox_not_ready');
  }

  /**
   * The provider where the sandbox has a slot, taking one if it can. A retry after a definite refusal holds none, and one
   * a day later has a hold that no longer counts. Either way it must win a slot again, like a new creation, and then it is
   * made where new ones are.
   */
  holdSlot(workspaceId: string): Hold | undefined {
    return this.db.transaction(() => {
      const held = heldProvisioning(this.db, workspaceId);

      if (held) return held;
      const provider = this.env.WORKSPACE_BACKEND;

      if (atCapacity(this.db, this.env, provider)) return undefined;

      return holdProvisioning(this.db, workspaceId, provider);
    });
  }

  /** Creates an admitted creation's sandbox, or finds the one it has. */
  private async provision(creation: SessionCreation): Promise<Provisioned> {
    const stored = readWorkspace(this.db, creation.workspaceId);

    if (stored) return success({ workspace: stored, existed: true });

    return tracedWake(
      creation.sessionId,
      'create',
      () => this.create(creation),
      (made) => (made.ok ? undefined : made.code),
    );
  }

  private async create(creation: SessionCreation): Promise<Provisioned> {
    const { workspaceId, sessionId } = creation;

    const held = this.holdSlot(workspaceId);

    if (!held) return failure('sandbox_limit_reached', { limit: this.env.MAX_SANDBOXES });
    const { provider } = held;
    const room = this.rooms[provider];
    // Until a look finds nothing and the next create gets a clear answer, an earlier one may have made it.
    const mayExist = this.landing.has(workspaceId);

    const refused = (reason: WorkspaceError['reason']) =>
      mayExist ? failure(WORKSPACE_API_ERROR[reason]) : this.noneMade(workspaceId, reason);

    const adopt = (made: Pick<WorkspaceEntry, 'sandboxId' | 'state'>) => {
      const lastActiveAt = new Date().toISOString();
      const workspace = WorkspaceEntry.parse({ ...made, id: workspaceId, sessionId, provider, lastActiveAt });
      adoptWorkspace(this.db, workspace);

      return workspace;
    };

    const isBehind = mayExist ? undefined : room.blocked(workspaceId);

    if (isBehind) return refused(isBehind);
    const wait = (this.landing.get(workspaceId) ?? 0) - Date.now();

    if (wait > 0) await Bun.sleep(wait);
    const since = Date.now();
    const found = await findWorkspace(this.env, provider, creation);

    if (found instanceof WorkspaceError) {
      room.heard(workspaceId, found);

      return madeNothing(found) ? refused(found.reason) : this.unclear(workspaceId, found.reason);
    }

    let sandboxId = found;

    if (sandboxId === null) {
      if (room.rests(workspaceId)) return failure('sandbox_not_ready');
      const blocked = room.blocked(workspaceId);

      if (blocked) return refused(blocked);
      this.landing.delete(workspaceId);

      const made = await createWorkspace(this.env, provider, creation, {
        installationId: installationId(this.db),
        // Each hold has a key of its own: it ends with a clear refusal, and lasts while there may be a sandbox.
        once: `${workspaceId}-${held.since}`,
      });

      // Our own server made it for an earlier try and deleted it since. The next message replaces it, like any other.
      if (made instanceof WorkspaceError && made.reason === 'expired')
        return success({ workspace: adopt({ sandboxId: workspaceId, state: 'deleted' }), existed: true });

      room.heard(workspaceId, made instanceof WorkspaceError ? made : undefined);

      if (made instanceof WorkspaceError)
        return madeNothing(made) ? this.noneMade(workspaceId, made.reason) : this.unclear(workspaceId, made.reason);
      sandboxId = made;
    }

    // Our own server and Boat answer while the VM still starts. Until it runs it has no row, so a try that ends here leaves a
    // sandbox that the next one finds, and still sets up.
    const failed = hasOwnLimits(provider)
      ? await this.untilItRuns({ provider, sandboxId, id: workspaceId, sessionId })
      : undefined;

    if (failed) {
      this.mayLand(workspaceId);

      return failed;
    }

    const workspace = adopt({ sandboxId, state: 'running' });
    logEvent('Sandbox made', { ...idsOf(creation), provider, ms: Date.now() - since });

    return success({ workspace, existed: false });
  }

  /** Waits for a new sandbox that still starts, and wakes one that an earlier try made and nobody has used since. */
  private async untilItRuns(made: Pick<WorkspaceEntry, 'provider' | 'sandboxId' | 'id' | 'sessionId'>) {
    const room = this.rooms[made.provider];
    const wait = () => room.untilUp(made.id, () => waitForWorkspace(this.env, made));
    let state = await wait();

    if (state === 'stopped') {
      if (room.rests(made.id)) return failure('sandbox_not_ready');
      const blocked = room.blocked(made.id);

      if (blocked) return failure(WORKSPACE_API_ERROR[blocked]);
      const { active } = sandboxTtls(this.env, made.provider);
      const failed = await resumeWorkspace(this.env, made, active, (wait) => room.aside(made.id, wait));
      room.heard(made.id, failed ?? undefined);

      if (failed) return failure(WORKSPACE_API_ERROR[failed.reason]);
      state = await wait();
    }

    if (state === 'running') return undefined;

    // Nobody has worked in it, so the next try makes another one. If this fails, the sweep deletes it.
    if (state instanceof WorkspaceError && state.reason === 'has_logins') await deleteWorkspace(this.env, made);

    // It has its start, so whatever else is wrong is wrong with this sandbox, and no sign of what others would get.
    return failure(
      state instanceof WorkspaceError && !isOwnTrouble(state) ? WORKSPACE_API_ERROR[state.reason] : 'sandbox_not_ready',
    );
  }

  /** Keeps the hold of a sandbox that may have been made. */
  private unclear(workspaceId: string, reason: WorkspaceError['reason']) {
    this.mayLand(workspaceId);

    return failure(WORKSPACE_API_ERROR[reason]);
  }

  /** Gives back the slot of a sandbox that was certainly not made. */
  private noneMade(workspaceId: string, reason: WorkspaceError['reason']) {
    releaseProvisioning(this.db, workspaceId);

    return failure(WORKSPACE_API_ERROR[reason]);
  }
}
