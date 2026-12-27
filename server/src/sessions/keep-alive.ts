import { dueCommands } from '../commands/background-store.ts';
import { endCommandsOfDeletedSandbox, refreshBackgrounds } from '../commands/background.ts';
import { openCommands } from '../commands/records.ts';
import { hasAwaitedCommand } from '../commands/unresolved.ts';
import type { StateDb } from '../db/state.ts';
import { resyncSandbox } from '../environments/sync.ts';
import { SessionStore, WORKER } from '../harness/session-store.ts';
import { sharing, thread, waitsFor } from '../harness/threads.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import type { SandboxUse } from '../sandboxes/provision.ts';

/** Whether a chat has a run, or a command that a call waits for or that is to wake it. */
const isAwake = (store: SessionStore): boolean =>
  store.isAwake() || openCommands(store).length > 0 || dueCommands(store).length > 0;

/** What the chats that work in the sandbox made for `id` do with it now. */
export function sandboxUse(db: StateDb, id: string): SandboxUse {
  if (sharing(db, id).some((chat) => isAwake(new SessionStore(db, chat)))) return 'active';

  return thread(db, id)?.role === WORKER && !waitsFor(db, id) ? 'spent' : 'idle';
}

/**
 * One keep-alive step; returns whether to run again.
 *
 * A sandbox pauses at its deadline whatever it is doing, so an active run pushes the deadline out, and resumes a sandbox
 * that paused under a command a tool call waits for, or that the agent is to be woken for. That may wait in line for
 * room, until `signal` aborts. Otherwise it sleeps on, also after the run: the next tool that needs it wakes it, and so
 * does the reconciler to stop a command. Once the run ends, one final renewal sets the deadline by what else goes on in the
 * sandbox. A failed final renewal is retried by the same job; the existing deadline is
 * the fallback. `changed` tells the session's streams and list row about a command the step ended or refreshed.
 */
export async function keepAlive(host: ToolHost, changed: () => void, signal: AbortSignal): Promise<boolean> {
  const active = isAwake(host.store);
  const place = host.store.place();

  if (!place) {
    if (endCommandsOfDeletedSandbox(host, undefined)) changed();

    return false;
  }

  const { sessionId, workspaceId } = place;

  if (openCommands(host.store).length === 0 && dueCommands(host.store).length === 0) {
    const state = await host.workspaces.state(sessionId, workspaceId);

    if (state === 'stopped' || state === 'waiting') return active;
  }

  const state = await host.workspaces.keepAlive(
    sessionId,
    workspaceId,
    active,
    () => hasAwaitedCommand(host) || dueCommands(host.store).length > 0,
    signal,
  );

  // A deleted sandbox took any command with it.
  if (state === 'deleted' && endCommandsOfDeletedSandbox(host, workspaceId)) changed();
  // It is still being made or could not be, or it sleeps and nothing waits for it: a run going on may need it later.
  if (state === 'starting' || state === 'stopped') return active;
  if (state !== 'running') return false;

  // On the final step too, so that a program that goes on after the run has the GitHub token for longer. A sandbox may stay
  // awake for an hour, and the program can outlive the token: the next command renews it.
  await resyncSandbox(host);

  // Every step, the final one included, while the sandbox runs anyway: background commands are refreshed only when
  // something reads the sandbox, and after the run nothing does. A failed refresh waits for the next look.
  // Those of its subagents too, which it may have asked to stop: they have no run left that would look.
  const refreshed = await toolWorkspace(host).then(
    async (sandbox) => {
      const { db, id } = host.store;
      const stores = sharing(db, id).map((chat) => new SessionStore(db, chat));
      const changes = await Promise.all(stores.map((store) => refreshBackgrounds({ ...host, store }, sandbox)));

      return changes.includes(true);
    },
    () => false,
  );

  if (refreshed) changed();

  return active;
}
