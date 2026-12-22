/**
 * Path: server/src/workspaces/sweep.ts
 * Used by: server/src/services.ts.
 * Purpose: Deleting sandboxes for good: those idle past the limit, those whose session was deleted, and those at the provider that no row points to.
 */

import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { logEvent } from '../errors.ts';
import { WorkspaceError } from './errors.ts';
import { deleteWorkspace, listSandboxes, settle } from './index.ts';
import { workspaceSettings } from './settings.ts';
import { changeWorkspace, installationId, knownSandbox, listWorkspaces, readWorkspace } from './store.ts';

/**
 * Deletes this installation's sandboxes that no row points to, such as one whose create succeeded but whose row was
 * never written. Only sandboxes stamped with this installation's ID are listed. One is left alone until it is as old
 * as the idle limit: a create in flight, or a retry that may still adopt its sandbox by metadata, is far younger. Rows
 * are never removed, so a sandbox the idle sweep is deleting or retrying still has its row and is skipped here.
 */
async function sweepOrphans(db: StateDb, env: Env, minAgeMs: number): Promise<void> {
  const listed = await settle(listSandboxes(env, installationId(db)));

  // A failed list deletes nothing.
  if (listed instanceof WorkspaceError) return logEvent('Orphan sandbox list failed', { reason: listed.reason });

  for (const { sandboxId, startedAt } of listed) {
    // Read after listing, and again for each one: a row written meanwhile claims its sandbox.
    if (startedAt + minAgeMs > Date.now() || knownSandbox(db, sandboxId)) continue;
    const failed = await settle(deleteWorkspace(env, sandboxId));

    if (failed instanceof WorkspaceError)
      logEvent('Orphan sandbox delete failed', { sandboxId, reason: failed.reason });
    else logEvent('Orphan sandbox deleted', { sandboxId });
  }
}

/** One sweep. A delete that fails is tried again by the next one. */
export async function sweepSandboxes(db: StateDb, env: Env): Promise<void> {
  const { deleteAfterMs } = workspaceSettings(env);

  for (const { id } of listWorkspaces(db)) {
    // Each delete takes a while, so a sandbox from the list may have seen activity since. Decide on its current state.
    const entry = readWorkspace(db, id);

    if (!entry || (entry.state === 'deleted' && !entry.deletePending)) continue;

    if (!entry.deletePending && Date.parse(entry.lastActiveAt) + deleteAfterMs > Date.now()) continue;
    // Claimed first, so no message can resume or touch a sandbox that this call is about to delete.
    changeWorkspace(db, id, (current) => ({ ...current, state: 'deleted', deletePending: true }));
    const failed = await settle(deleteWorkspace(env, entry.sandboxId));

    if (failed instanceof WorkspaceError) logEvent('Sandbox delete failed', { sandboxId: entry.sandboxId });
    else changeWorkspace(db, id, ({ deletePending: _done, ...current }) => current);
  }

  await sweepOrphans(db, env, deleteAfterMs);
}
