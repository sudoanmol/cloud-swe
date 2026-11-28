/**
 * Path: server/src/sessions/keep-alive.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: A durable job that keeps the sandbox alive while a run is active and shortens its life once the run ends.
 */

import { catalogStub } from '../env.ts';
import { refreshGitAccessIfNeeded } from '../git/access.ts';
import { PollingJob } from '../polling-job.ts';
import { refreshOpenBackground } from '../sandbox/background.ts';
import { endCommandsOfDeletedSandbox } from '../sandbox/command-lifecycle.ts';
import { commandOperations } from '../sandbox/command-records.ts';
import { refreshNetworkAccessIfNeeded } from '../sandbox/egress.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { requireSession } from '../thread-store.ts';
import { workspaceSettings } from '../workspaces/settings.ts';

/** A run is active while Pi works in any of the session's conversations, which share the sandbox, or a command is open. */
async function runActive(host: ToolHost): Promise<boolean> {
  const conversations = await host.harness.sessions.list();

  return conversations.some(({ busy }) => busy) || (await commandOperations(host)).length > 0;
}

/**
 * One keep-alive step; returns whether to run again.
 *
 * A sandbox pauses at its deadline whatever it is doing, so an active run resumes it and pushes the deadline out. Once
 * the run ends, one final renewal shortens it to a few minutes so the sandbox pauses soon and frees its slot. A failed
 * final renewal is retried by the same job; the existing deadline is the fallback.
 */
async function keepAliveTick(host: ToolHost, changed: () => void): Promise<boolean> {
  const session = await requireSession(host.storage);
  const active = await runActive(host);

  const state = await catalogStub(host.env).keepAlive(session.id, session.workspace.id, active ? 'active' : 'finished');

  // Only a finished run reads `stopped` here, since an active one resumes the sandbox; either way nothing is left to
  // keep alive. A deleted sandbox took any command with it.
  if (state === 'deleted' && (await endCommandsOfDeletedSandbox(host))) changed();

  if (state !== 'running') return false;

  // On the final tick too: the sandbox then runs at most IDLE_TTL_SECONDS, less than the refresh margin, so its token outlives it.
  await refreshNetworkAccessIfNeeded(host);

  if (active) await refreshGitAccessIfNeeded(host);

  // Every tick, the final one included, while the sandbox runs anyway: background commands are refreshed only when
  // something reads the sandbox, and after the run nothing does. A failed refresh waits for the next look.
  const refreshed = await toolWorkspace(host).then(
    (workspace) => refreshOpenBackground(host, workspace),
    () => false,
  );

  if (refreshed) changed();

  return active;
}

/** `changed` tells the session's streams and list row about a background command the tick ended or refreshed. */
export const keepAliveJob = (host: () => ToolHost, changed: () => void) =>
  new PollingJob({
    capability: 'keep-alive',
    job: 'keep-alive',
    step: () => keepAliveTick(host(), changed),
    everyMs: () => workspaceSettings(host().env).keepAliveMs,
    firstAfterMs: 0,
  });
