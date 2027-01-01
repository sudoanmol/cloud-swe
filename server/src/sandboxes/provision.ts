import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { singleFlight, sleep } from '../lib/concurrency.ts';
import { failure, logEvent, logFault, type Result, success } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { isOwnTrouble, madeNothing, shortageOf, WORKSPACE_API_ERROR, WorkspaceError } from './errors.ts';
import {
  createWorkspace,
  deleteWorkspace,
  findWorkspace,
  inspectWorkspace,
  openSandbox,
  resumeWorkspace,
  type Sandbox,
  waitForWorkspace,
} from './index.ts';
import type { RoomLine } from './room.ts';
import { sandboxTtls } from './settings.ts';
import {
  adoptWorkspace,
  changeWorkspace,
  holdProvisioning,
  heldProvisioning,
  installationId,
  isGone,
  readReplacement,
  readWorkspace,
  releaseProvisioning,
  sessionCreation,
  SessionCreation,
  WorkspaceEntry,
  type WorkspaceProvider,
  writeReplacement,
} from './store.ts';

const idsOf = ({ sessionId, workspaceId }: SessionCreation) => ({ chat: sessionId, sandbox: workspaceId });

export const newCreation = (
  intent: Pick<z.input<typeof SessionCreation>, 'request' | 'model' | 'isTest'>,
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
 * keyed by the deleted workspace, so retried messages share one replacement. Undefined for a session deleted since.
 */
export function admitReplacement(
  db: StateDb,
  env: Pick<Env, 'WORKSPACE_BACKEND'>,
  sessionId: string,
  oldWorkspaceId: string,
): SessionCreation | undefined {
  return db.transaction(() => {
    const stored = readReplacement(db, oldWorkspaceId);

    if (stored) return stored;
    const original = sessionCreation(db, sessionId);

    if (!original) return undefined;
    const creation = newCreation(original, sessionId);
    writeReplacement(db, oldWorkspaceId, creation, env.WORKSPACE_BACKEND);

    return creation;
  });
}

/** What a chat does around its first sandbox. The sessions, which are made after the sandboxes' owner, provide it. */
export type FirstSandbox = {
  /** Sets the new sandbox up, before anything else gets to use it. Called again when a stop of the server cut it short. */
  prepare: (creation: SessionCreation, sandbox: Sandbox) => Promise<void>;
  /** What the chat's clients see of its sandbox changed. */
  changed: (sessionId: string) => void;
};

/**
 * What the chats that work in a sandbox do with it: something goes on, or nothing. `spent` is that of a subagent which has
 * reported, and which probably nobody needs again.
 */
export type SandboxUse = 'active' | 'idle' | 'spent';

/** What the sandboxes' owner asks and tells the chats that work in one, by the chat it was made for. */
export type Users = {
  use: (sessionId: string) => SandboxUse;
  /** Before each start: its files may be older than what was last put into it. */
  starts: (sessionId: string) => void;
  /** Before a start that loses what was written after the last save. */
  goesBack: (sessionId: string, savedAt: string | undefined) => void;
};

type Provisioned = Result<{ workspace: WorkspaceEntry; existed: boolean }>;

/** Makes admitted sandboxes: a chat's first one in the background, shared by everyone who needs it. */
export class Provisioner {
  private readonly db: StateDb;
  private readonly env: Env;
  private readonly first: FirstSandbox & Pick<Users, 'starts'>;
  private readonly rooms: Record<WorkspaceProvider, RoomLine>;
  // Everyone who needs a chat's first sandbox shares one lookup and create, kept until the sandbox is set up.
  private readonly making = singleFlight<Result<WorkspaceEntry>>();
  // By workspace ID, until when a create that got no clear answer may still turn up at the provider.
  private readonly landing = new Map<string, number>();

  constructor(
    db: StateDb,
    env: Env,
    first: FirstSandbox & Pick<Users, 'starts'>,
    rooms: Record<WorkspaceProvider, RoomLine>,
  ) {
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
      const provisioned = await this.provision(creation, { setUp: true });

      if (!provisioned.ok) {
        // The chat shows it only once something needs the sandbox. The line for room logs its own waits.
        if (!shortageOf(provisioned.code))
          logEvent('Sandbox not made', { ...idsOf(creation), reason: provisioned.code }, 'warn');

        return provisioned;
      }

      const { workspace, existed } = provisioned.value;

      if (existed) {
        if (!heldProvisioning(this.db, workspace.id)) return success(workspace);
        const failed = await this.runsAgain(workspace);

        if (failed) return failed;
      }

      await this.first.prepare(creation, openSandbox(this.env, workspace));
      releaseProvisioning(this.db, workspace.id);

      return success(workspace);
    } catch (error) {
      logFault('Sandbox creation failed', error, idsOf(creation));

      return failure('internal_error');
    }
  }

  /** Before the set-up of a sandbox that a stop of the server cut short, perhaps long ago. One deleted since needs none. */
  private async runsAgain(workspace: WorkspaceEntry): Promise<Result<WorkspaceEntry> | undefined> {
    const isLost = isGone(workspace) || (await inspectWorkspace(this.env, workspace)) === 'deleted';

    if (!isLost) return this.untilItRuns(workspace);
    releaseProvisioning(this.db, workspace.id);

    return success(workspace);
  }

  /** Makes sure a replacement's sandbox exists and runs. Safe to repeat for the same creation. */
  async ensure(creation: SessionCreation): Promise<Result<WorkspaceEntry>> {
    const provisioned = await this.provision(creation);

    if (!provisioned.ok) return provisioned;
    const { workspace, existed } = provisioned.value;

    if (isGone(workspace)) return success(workspace);
    const state = await waitForWorkspace(this.env, workspace);

    if (state instanceof WorkspaceError) return failure(WORKSPACE_API_ERROR[state.reason]);

    // A retry may find its sandbox stopped or deleted since; that is a session state, not a failure.
    if (state !== 'running' && !(existed && (state === 'stopped' || state === 'deleted')))
      return failure('sandbox_not_ready');

    changeWorkspace(this.db, workspace.id, (entry) => ({ ...entry, state }));

    // The sweep may have claimed it meanwhile.
    return success(readWorkspace(this.db, workspace.id) ?? { ...workspace, state: 'deleted' });
  }

  /** Creates an admitted creation's sandbox, or finds the one it has. `setUp`: it isn't done with that. */
  private async provision(creation: SessionCreation, { setUp = false } = {}): Promise<Provisioned> {
    const stored = readWorkspace(this.db, creation.workspaceId);

    if (stored) return success({ workspace: stored, existed: true });

    return tracedWake(
      creation.sessionId,
      'create',
      () => this.create(creation, setUp),
      (made) => (made.ok ? undefined : made.code),
    );
  }

  private async create(creation: SessionCreation, setUp: boolean): Promise<Provisioned> {
    const { workspaceId, sessionId } = creation;

    // A retry after a clear refusal has no hold, and one a day later has one that no longer counts. Then it is made where
    // new ones are.
    const held =
      heldProvisioning(this.db, workspaceId) ?? holdProvisioning(this.db, workspaceId, this.env.WORKSPACE_BACKEND);
    const { provider } = held;
    const room = this.rooms[provider];
    // Until a look finds nothing and the next create gets a clear answer, an earlier one may have made it.
    const mayExist = this.landing.has(workspaceId);

    const refused = (reason: WorkspaceError['reason']) =>
      mayExist ? failure(WORKSPACE_API_ERROR[reason]) : this.noneMade(workspaceId, reason);

    const adopt = (made: Pick<WorkspaceEntry, 'sandboxId' | 'state'>) => {
      const lastActiveAt = new Date().toISOString();
      const workspace = WorkspaceEntry.parse({ ...made, id: workspaceId, sessionId, provider, lastActiveAt });
      adoptWorkspace(this.db, workspace, { setUp: setUp && !isGone(workspace) });

      return workspace;
    };

    const isBehind = mayExist ? undefined : room.blocked(workspaceId);

    if (isBehind) return refused(isBehind);
    const wait = (this.landing.get(workspaceId) ?? 0) - Date.now();

    if (wait > 0) await sleep(wait);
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

    // A provider may answer while the VM still starts. Until it runs it has no row, so a try that ends here leaves a
    // sandbox that the next one finds, and still sets up.
    const failed = await this.untilItRuns({ provider, sandboxId, id: workspaceId, sessionId });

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
      this.first.starts(made.sessionId);
      const failed = await resumeWorkspace(this.env, made, active, {
        aside: (wait) => room.aside(made.id, wait),
        // Nobody has worked in it yet.
        goesBack: () => undefined,
      });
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

  /** Ends the hold of a sandbox that was certainly not made. */
  private noneMade(workspaceId: string, reason: WorkspaceError['reason']) {
    releaseProvisioning(this.db, workspaceId);

    return failure(WORKSPACE_API_ERROR[reason]);
  }
}
