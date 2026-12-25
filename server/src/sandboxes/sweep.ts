import type { StateDb } from '../db/state.ts';
import type { Env } from '../env.ts';
import { logEvent } from '../lib/errors.ts';
import { WorkspaceError } from './errors.ts';
import { configuredProviders, deleteWorkspace, listSandboxes, tidyCopies } from './index.ts';
import { deleteAfterMs } from './settings.ts';
import {
  changeWorkspace,
  installationId,
  knownSandbox,
  listWorkspaces,
  readWorkspace,
  type WorkspaceProvider,
} from './store.ts';

/**
 * Deletes this installation's sandboxes at a provider that no row points to, such as one whose create succeeded but whose
 * row was never written. Only sandboxes stamped with this installation's ID are listed. One is left alone until it is as
 * old as the idle limit: a create in flight, or a retry that may still adopt its sandbox by metadata, is far younger. Rows
 * are never removed, so a sandbox the idle sweep is deleting or retrying still has its row and is skipped here.
 */
async function sweepOrphans(db: StateDb, env: Env, provider: WorkspaceProvider): Promise<void> {
  const listed = await listSandboxes(env, provider, installationId(db));

  // A failed list deletes nothing.
  if (listed instanceof WorkspaceError)
    return logEvent('Orphan sandboxes not listed', { provider, reason: listed.reason }, 'warn');

  for (const { sandboxId, startedAt } of listed) {
    // Read after listing, and again for each one: a row written meanwhile claims its sandbox.
    if (startedAt + deleteAfterMs(env, provider) > Date.now() || knownSandbox(db, sandboxId)) continue;
    const failed = await deleteWorkspace(env, { provider, sandboxId });

    if (failed instanceof WorkspaceError)
      logEvent('Sandbox not deleted', { sandbox: sandboxId, provider, reason: failed.reason }, 'warn');
    else logEvent('Sandbox deleted', { sandbox: sandboxId, provider, reason: 'orphan' });
  }
}

/** One sweep. A delete that fails is tried again by the next one. */
export async function sweepSandboxes(db: StateDb, env: Env): Promise<void> {
  for (const { id } of listWorkspaces(db)) {
    // Each delete takes a while, so a sandbox from the list may have seen activity since. Decide on its current state.
    const entry = readWorkspace(db, id);

    if (!entry || entry.state === 'deleted') continue;
    const due = Date.parse(entry.lastActiveAt) + deleteAfterMs(env, entry.provider);

    if (entry.state !== 'deleting' && due > Date.now()) continue;
    // Claimed first, so no message can resume or touch a sandbox that this call is about to delete.
    changeWorkspace(db, id, (current) => ({ ...current, state: 'deleting' }));
    const failed = await deleteWorkspace(env, entry);

    const about = { chat: entry.sessionId, sandbox: id, provider: entry.provider };

    if (failed instanceof WorkspaceError) {
      logEvent('Sandbox not deleted', { ...about, reason: failed.reason }, 'warn');
      continue;
    }

    changeWorkspace(db, id, (current) => ({ ...current, state: 'deleted' }));
    logEvent('Sandbox deleted', { ...about, reason: due > Date.now() ? 'chat_deleted' : 'unused' });
  }

  for (const provider of configuredProviders(env)) {
    await sweepOrphans(db, env, provider);
    await tidyCopies(env, provider, installationId(db));
  }
}
