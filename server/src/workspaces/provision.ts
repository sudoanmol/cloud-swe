/**
 * Path: server/src/workspaces/provision.ts
 * Used by: server/src/workspaces/lifecycle.ts.
 * Purpose: The MAX_SANDBOXES cap, the admission of a sandbox that replaces a deleted one, and making the sandbox of an admitted creation. Safe to repeat.
 */

import { SessionCreation, WorkspaceEntry } from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { singleFlight } from '../concurrency.ts';
import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { fail } from '../errors.ts';
import { WORKSPACE_API_ERROR, WorkspaceError } from './errors.ts';
import { recoverOrProvisionWorkspace, settle, waitForWorkspace } from './index.ts';
import { sandboxLimitParams, workspaceSettings } from './settings.ts';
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
  writeReplacement,
} from './store.ts';

/** Whether MAX_SANDBOXES already run, by stored state only, so it costs no provider call. */
export const atCapacity = (db: StateDb, env: Pick<Env, 'MAX_SANDBOXES'>, except?: string): boolean =>
  runningCount(db, except) >= workspaceSettings(env).maxSandboxes;

/** A replacement that is not admitted; the session turns it into the message's error. */
export type ReplacementRefusal = { ok: false; reason: 'limit' | 'unavailable' };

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
): { ok: true; creation: SessionCreation } | ReplacementRefusal {
  return db.transaction(() => {
    const stored = readReplacement(db, oldWorkspaceId);

    if (stored) return { ok: true, creation: stored };

    if (atCapacity(db, env)) return { ok: false, reason: 'limit' };
    const original = sessionCreation(db, sessionId);

    if (!original) return { ok: false, reason: 'unavailable' };
    const creation = newCreation(original, sessionId);
    writeReplacement(db, oldWorkspaceId, creation);

    return { ok: true, creation };
  });
}

export class Provisioner {
  private readonly db: StateDb;
  private readonly env: Env;
  // E2B has no idempotency key on create, and its list takes up to about half a second to show a new sandbox (measured).
  // So retries of one creation that arrive together must share one lookup and create, kept until the result is stored.
  private readonly provisioning = singleFlight<{ workspace: WorkspaceEntry; existed: boolean }>();

  constructor(db: StateDb, env: Env) {
    this.db = db;
    this.env = env;
  }

  /** Ensures the creation's own sandbox exists and is running. Safe to repeat for the same creation. */
  async ensure(creation: SessionCreation): Promise<WorkspaceEntry> {
    const { workspace, existed } = await this.provisioning.run(creation.workspaceId, () => this.provision(creation));
    const state = await settle(waitForWorkspace(this.env, workspace.sandboxId));

    if (state instanceof WorkspaceError) fail(WORKSPACE_API_ERROR[state.reason]);

    // A retried creation may find its sandbox stopped since; that is a session state, not a failure.
    if (state !== 'running' && !(existed && (state === 'stopped' || state === 'deleted'))) fail('sandbox_not_ready');

    return workspace;
  }

  /**
   * A retry after a definite refusal holds no slot, and one a day later has a hold that no longer counts. Either way it
   * must win a slot again, like a new creation.
   */
  private holdSlot(workspaceId: string) {
    const held = this.db.transaction(() => {
      if (holdsProvisioning(this.db, workspaceId)) return true;

      if (atCapacity(this.db, this.env)) return false;
      holdProvisioning(this.db, workspaceId);

      return true;
    });

    if (!held) fail('sandbox_limit_reached', sandboxLimitParams(this.env));
  }

  private async provision(creation: SessionCreation) {
    const stored = readWorkspace(this.db, creation.workspaceId);

    if (stored) return { workspace: stored, existed: true };
    this.holdSlot(creation.workspaceId);
    const sandboxId = await settle(recoverOrProvisionWorkspace(this.env, creation, installationId(this.db)));

    if (sandboxId instanceof WorkspaceError) {
      // Only a definite refusal proves nothing was created. Any other failure may have made a sandbox, so it keeps
      // holding a slot until the retry window closes.
      if (sandboxId.reason === 'refused' || sandboxId.reason === 'configuration')
        releaseProvisioning(this.db, creation.workspaceId);

      fail(WORKSPACE_API_ERROR[sandboxId.reason]);
    }

    const workspace = WorkspaceEntry.parse({
      id: creation.workspaceId,
      sessionId: creation.sessionId,
      provider: this.env.WORKSPACE_BACKEND,
      sandboxId,
      state: 'running',
      lastActiveAt: new Date().toISOString(),
    });

    adoptWorkspace(this.db, workspace);

    return { workspace, existed: false };
  }
}
