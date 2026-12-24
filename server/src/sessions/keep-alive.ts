import { endCommandsOfDeletedSandbox, refreshOpenBackground } from '../commands/background.ts';
import { openCommands } from '../commands/records.ts';
import { type ToolHost, toolWorkspace } from '../core/tool-host.ts';
import { resyncSandbox } from '../environments/sync.ts';

/**
 * Looks whether a run is active and stores the answer, which is what a restarted server goes by. A run is active while
 * Pi has work in any of the session's conversations, which share the sandbox, or a command is open. Called under the
 * session's admission lock: a message Pi is about to get would not count yet.
 */
export async function checkActive({ store, harness }: ToolHost): Promise<boolean> {
  const { active, at } = (await harness.pi()).wake();
  const running = active || at !== undefined || openCommands(store).length > 0;
  store.setAwake(running);

  return running;
}

/**
 * One keep-alive step; returns whether to run again.
 *
 * A sandbox pauses at its deadline whatever it is doing, so an active run resumes it and pushes the deadline out. Once
 * the run ends, one final renewal shortens it to a few minutes so the sandbox pauses soon and frees its slot. A failed
 * final renewal is retried by the same job; the existing deadline is the fallback. `changed` tells the session's
 * streams and list row about a command the step ended or refreshed.
 */
export async function keepAlive(host: ToolHost, active: boolean, changed: () => void): Promise<boolean> {
  const session = host.store.requireSession();
  const state = await host.workspaces.keepAlive(session.id, session.workspace.id, active ? 'active' : 'finished');

  // Only a finished run reads `stopped` here, since an active one resumes the sandbox; either way nothing is left to
  // keep alive. A deleted sandbox took any command with it.
  if (state === 'deleted' && endCommandsOfDeletedSandbox(host)) changed();
  // Its first sandbox is still being made, or could not be: a run going on may need it kept alive later.
  if (state === 'starting') return active;
  if (state !== 'running') return false;

  // On the final step too: the sandbox then runs at most IDLE_TTL_SECONDS, less than the token's margin, so its GitHub token
  // outlives it.
  await resyncSandbox(host);

  // Every step, the final one included, while the sandbox runs anyway: background commands are refreshed only when
  // something reads the sandbox, and after the run nothing does. A failed refresh waits for the next look.
  const refreshed = await toolWorkspace(host).then(
    (sandbox) => refreshOpenBackground(host, sandbox),
    () => false,
  );

  if (refreshed) changed();

  return active;
}
