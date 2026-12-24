import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { Job } from '../lib/job.ts';
import { dueCommands } from './background-store.ts';
import { endCommandsOfDeletedSandbox, refreshBackgrounds } from './background.ts';
import { reconcileCommands } from './interrupt.ts';
import { openCommands } from './records.ts';

/** Looks at the commands the agent is to be woken for. Returns whether one moved on. */
async function lookAtDue(host: ToolHost): Promise<boolean> {
  const { store, workspaces } = host;
  const due = dueCommands(store);

  if (due.length === 0) return false;

  try {
    return await refreshBackgrounds(host, await toolWorkspace(host), due);
  } catch (error) {
    if ((await workspaces.state(store.id, store.requireSession().workspace.id)) !== 'deleted') throw error;

    return endCommandsOfDeletedSandbox(host);
  }
}

/**
 * Looks after the commands no tool call waits for, so no read route has to: it stops those whose call is over, and
 * finds the end of those the agent is to be woken for. It keeps looking while there are any of either, or a call's
 * command is open. Nothing else tells of a command it closes, so `changed` does.
 */
export const commandReconciler = (env: ToolHost['env'], host: () => ToolHost, changed: () => void) =>
  new Job({
    name: 'command-reconciler',
    async step() {
      const { store } = host();
      const before = openCommands(store).length;
      await reconcileCommands(host());
      const open = openCommands(store).length;
      const hasMoved = await lookAtDue(host());

      if (open !== before || hasMoved) changed();

      return open > 0 || dueCommands(store).length > 0;
    },
    everyMs: env.COMMAND_RECONCILE_MS,
  });
