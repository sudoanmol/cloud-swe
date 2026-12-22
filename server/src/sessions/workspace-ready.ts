/**
 * Path: server/src/sessions/workspace-ready.ts
 * Used by: server/src/sessions/controller.ts.
 * Purpose: Makes a session's sandbox usable before a message is admitted: resumes a stopped one, or replaces a deleted one with a new empty sandbox and queues a notice for the model.
 */

import type { StoredSession } from '@cloud-swe/protocol/storage';

import { type ApiFailure, failure } from '../errors.ts';
import { branchSuffix } from '../repos.ts';
import { backgroundOfDeletedSandbox } from '../sandbox/background.ts';
import { endCommandsOfDeletedSandbox } from '../sandbox/command-lifecycle.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { sandboxReplacedNotice } from './notice.ts';

async function replaceWorkspace(host: ToolHost, session: StoredSession) {
  const { store, workspaces } = host;
  const replaced = await workspaces.replace(session.id, session.workspace.id);

  if (!replaced.ok) return replaced;

  const repos = store
    .repos()
    .map((repo) => `${repo.url} at ${repo.path}, session branches cloud-swe/*-${branchSuffix(session.id)}`);

  const background = backgroundOfDeletedSandbox(store, session.workspace.id).map(
    (row) => `${row.command} (background command ${row.id})`,
  );

  store.rebindWorkspace(replaced.workspaceId, sandboxReplacedNotice(repos, background));
  // The new sandbox has none of the old one's processes, background commands included.
  endCommandsOfDeletedSandbox(host);

  return replaced;
}

/** Undefined once the sandbox is usable, else the error to answer the message with. */
export async function readyWorkspace(host: ToolHost): Promise<ApiFailure | undefined> {
  const session = host.store.requireSession();
  const resumed = await host.workspaces.resume(session.id, session.workspace.id);
  const result = resumed.ok || resumed.reason !== 'expired' ? resumed : await replaceWorkspace(host, session);

  if (result.ok) return undefined;

  return result.reason === 'limit'
    ? failure('sandbox_limit_reached', { limit: host.env.MAX_SANDBOXES })
    : failure('sandbox_not_ready');
}
