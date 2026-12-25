import { endCommandsOfDeletedSandbox, refreshOpenBackground } from '../commands/background.ts';
import { hasAwaitedCommand } from '../commands/interrupt.ts';
import { openCommands } from '../commands/records.ts';
import { resyncSandbox } from '../environments/sync.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';

/**
 * One keep-alive step; returns whether to run again.
 *
 * A sandbox pauses at its deadline whatever it is doing, so an active run pushes the deadline out, and resumes a sandbox
 * that paused under a command a tool call waits for. That may wait in line for room, until `signal` aborts. Otherwise it
 * sleeps on, also after the run: the next tool that needs it wakes it, and so does the reconciler to stop a command. Once
 * the run ends, one final renewal shortens the deadline to a few minutes, so the sandbox pauses soon and frees its slot. A
 * failed final renewal is retried by the same job; the existing deadline is the fallback. `changed` tells the session's
 * streams and list row about a command the step ended or refreshed.
 */
export async function keepAlive(
  host: ToolHost,
  active: boolean,
  changed: () => void,
  signal: AbortSignal,
): Promise<boolean> {
  const session = host.store.requireSession();
  const { id } = session.workspace;

  if (openCommands(host.store).length === 0) {
    const state = await host.workspaces.state(session.id, id);

    if (state === 'stopped' || state === 'waiting') return active;
  }

  const state = await host.workspaces.keepAlive(
    session.id,
    id,
    active ? 'active' : 'finished',
    () => hasAwaitedCommand(host),
    signal,
  );

  // A deleted sandbox took any command with it.
  if (state === 'deleted' && endCommandsOfDeletedSandbox(host)) changed();
  // It is still being made or could not be, or it sleeps and nothing waits for it: a run going on may need it later.
  if (state === 'starting' || state === 'stopped') return active;
  if (state !== 'running') return false;

  // On the final step too, so that the GitHub token outlives a sandbox at E2B, which runs for minutes more. One on our own
  // server may stay awake for an hour, and a program that goes on in it can outlive the token: the next command renews it.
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
