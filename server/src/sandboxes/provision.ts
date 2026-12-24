import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { singleFlight } from '../lib/concurrency.ts';
import { failure, logEvent, logFault, type Result, success } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { WORKSPACE_API_ERROR, WorkspaceError } from './errors.ts';
import { openSandbox, provisionWorkspace, type Sandbox, waitForWorkspace } from './index.ts';
import {
  adoptWorkspace,
  holdProvisioning,
  holdsProvisioning,
  installationId,
  readReplacement,
  readWorkspace,
  releaseProvisioning,
  runningCount,
  sessionCreation,
  SessionCreation,
  WorkspaceEntry,
  writeReplacement,
} from './store.ts';

/** Whether MAX_SANDBOXES already run, by stored state only, so it costs no provider call. */
export const atCapacity = (db: StateDb, env: Pick<Env, 'MAX_SANDBOXES'>, except?: string): boolean =>
  runningCount(db, except) >= env.MAX_SANDBOXES;

export const newCreation = (
  intent: Pick<z.input<typeof SessionCreation>, 'request' | 'template' | 'model'>,
  sessionId: string,
) =>
  SessionCreation.parse({
    ...intent,
    sessionId,
    workspaceId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  });

/**
 * Records the intent for a new sandbox that replaces a deleted one, or returns the one already recorded. The intent is
 * keyed by the deleted workspace, so retried messages share one replacement. It is checked against the cap like a creation.
 */
export function admitReplacement(
  db: StateDb,
  env: Pick<Env, 'MAX_SANDBOXES'>,
  sessionId: string,
  oldWorkspaceId: string,
): SessionCreation | 'limit' | 'unavailable' {
  return db.transaction(() => {
    const stored = readReplacement(db, oldWorkspaceId);

    if (stored) return stored;

    if (atCapacity(db, env)) return 'limit';
    const original = sessionCreation(db, sessionId);

    if (!original) return 'unavailable';
    const creation = newCreation(original, sessionId);
    writeReplacement(db, oldWorkspaceId, creation);

    return creation;
  });
}

/** What a chat does around its first sandbox. The sessions, which are made after the sandboxes' owner, provide it. */
export type FirstSandbox = {
  /** Sets the new sandbox up, before anything else gets to use it. Called once for each. */
  prepare: (creation: SessionCreation, sandbox: Sandbox) => Promise<void>;
  /** The sandbox is ready, or could not be made. */
  settled: (sessionId: string) => void;
};

type Provisioned = Result<{ workspace: WorkspaceEntry; existed: boolean }>;

/** Makes admitted sandboxes: a chat's first one in the background, shared by everyone who needs it. */
export class Provisioner {
  private readonly db: StateDb;
  private readonly env: Env;
  private readonly first: FirstSandbox;
  // E2B has no idempotency key on create, and its list takes up to about half a second to show a new sandbox (measured).
  // So everyone who needs a chat's first sandbox shares one lookup and create, kept until the sandbox is set up.
  private readonly making = singleFlight<Result<WorkspaceEntry>>();
  // By workspace ID, until when a create that got no clear answer may still turn up at the provider.
  private readonly landing = new Map<string, number>();

  constructor(db: StateDb, env: Env, first: FirstSandbox) {
    this.db = db;
    this.env = env;
    this.first = first;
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

    if (!joined) void made.then(() => this.first.settled(sessionId));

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
        // The chat shows it only once something needs the sandbox.
        logEvent('Sandbox not made', { chat: creation.sessionId, reason: provisioned.code }, 'warn');

        return provisioned;
      }

      const { workspace, existed } = provisioned.value;

      if (!existed) await this.first.prepare(creation, openSandbox(this.env, workspace));

      return success(workspace);
    } catch (error) {
      logFault('Sandbox creation failed', error, { chat: creation.sessionId });

      return failure('internal_error');
    }
  }

  /** Makes sure a replacement's sandbox exists and runs. Safe to repeat for the same creation. */
  async ensure(creation: SessionCreation): Promise<Result<WorkspaceEntry>> {
    const provisioned = await this.provision(creation);

    if (!provisioned.ok) return provisioned;
    const { workspace, existed } = provisioned.value;
    const state = await waitForWorkspace(this.env, workspace.sandboxId);

    if (state instanceof WorkspaceError) return failure(WORKSPACE_API_ERROR[state.reason]);

    // A retry may find its sandbox stopped since; that is a session state, not a failure.
    return state === 'running' || (existed && (state === 'stopped' || state === 'deleted'))
      ? success(workspace)
      : failure('sandbox_not_ready');
  }

  /**
   * Whether the sandbox has a slot, taking one if it can. A retry after a definite refusal holds none, and one a day
   * later has a hold that no longer counts. Either way it must win a slot again, like a new creation.
   */
  holdSlot(workspaceId: string): boolean {
    return this.db.transaction(() => {
      if (holdsProvisioning(this.db, workspaceId)) return true;

      if (atCapacity(this.db, this.env)) return false;
      holdProvisioning(this.db, workspaceId);

      return true;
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

    if (!this.holdSlot(workspaceId)) return failure('sandbox_limit_reached', { limit: this.env.MAX_SANDBOXES });
    const wait = (this.landing.get(workspaceId) ?? 0) - Date.now();

    if (wait > 0) await Bun.sleep(wait);
    this.landing.delete(workspaceId);
    const sandboxId = await provisionWorkspace(this.env, creation, installationId(this.db));

    if (sandboxId instanceof WorkspaceError) {
      // Only a definite refusal proves nothing was created. Any other failure may have made a sandbox, so it keeps
      // holding a slot until the retry window closes.
      if (sandboxId.reason === 'refused' || sandboxId.reason === 'configuration')
        releaseProvisioning(this.db, workspaceId);
      else this.mayLand(workspaceId);

      return failure(WORKSPACE_API_ERROR[sandboxId.reason]);
    }

    const workspace = WorkspaceEntry.parse({
      id: workspaceId,
      sessionId,
      provider: this.env.WORKSPACE_BACKEND,
      sandboxId,
      state: 'running',
      lastActiveAt: new Date().toISOString(),
    });

    adoptWorkspace(this.db, workspace);

    return success({ workspace, existed: false });
  }
}
