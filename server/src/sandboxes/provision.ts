import type { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { WORKSPACE_API_ERROR, WorkspaceError } from './errors.ts';
import { provisionWorkspace } from './index.ts';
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

/**
 * A retry after a definite refusal holds no slot, and one a day later has a hold that no longer counts. Either way it
 * must win a slot again, like a new creation.
 */
const holdSlot = (db: StateDb, env: Env, workspaceId: string): boolean =>
  db.transaction(() => {
    if (holdsProvisioning(db, workspaceId)) return true;

    if (atCapacity(db, env)) return false;
    holdProvisioning(db, workspaceId);

    return true;
  });

export type Provisioned = Result<{ workspace: WorkspaceEntry; existed: boolean }>;

/** Creates an admitted creation's sandbox, or finds the one it has. */
export async function provision(db: StateDb, env: Env, creation: SessionCreation): Promise<Provisioned> {
  const stored = readWorkspace(db, creation.workspaceId);

  if (stored) return success({ workspace: stored, existed: true });

  if (!holdSlot(db, env, creation.workspaceId)) return failure('sandbox_limit_reached', { limit: env.MAX_SANDBOXES });
  const sandboxId = await provisionWorkspace(env, creation, installationId(db));

  if (sandboxId instanceof WorkspaceError) {
    // Only a definite refusal proves nothing was created. Any other failure may have made a sandbox, so it keeps
    // holding a slot until the retry window closes.
    if (sandboxId.reason === 'refused' || sandboxId.reason === 'configuration')
      releaseProvisioning(db, creation.workspaceId);

    return failure(WORKSPACE_API_ERROR[sandboxId.reason]);
  }

  const workspace = WorkspaceEntry.parse({
    id: creation.workspaceId,
    sessionId: creation.sessionId,
    provider: env.WORKSPACE_BACKEND,
    sandboxId,
    state: 'running',
    lastActiveAt: new Date().toISOString(),
  });

  adoptWorkspace(db, workspace);

  return success({ workspace, existed: false });
}
