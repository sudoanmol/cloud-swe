import type { Session } from '@cloud-swe/protocol';
import { Effect } from 'effect';

import { liveTaskIds, type ToolHost, toolWorkspace } from '../core/tool-host.ts';
import { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import {
  type CommandOperation,
  isOpen,
  markUncertain,
  type OpenCommandOperation,
  openCommands,
  pollCommand,
  requestInterruption,
  stoppingLimits,
  unresolvedReason,
  writeCancelMarker,
} from './records.ts';

async function interruptCommand(host: ToolHost, sandbox: Sandbox, initial: CommandOperation): Promise<boolean> {
  const operation = requestInterruption(host, initial);

  if (!isOpen(operation)) return true;

  try {
    await writeCancelMarker(sandbox, operation.record.identity);
    const limits = stoppingLimits(host.env);

    // Settles only once the command is no longer open.
    await Effect.runPromise(
      pollCommand(host, sandbox, operation, {
        every: '100 millis',
        deadline: `${limits.frozenMs + 3_000} millis`,
        limits,
      }),
    );

    return true;
  } catch {
    markUncertain(host, operation);

    return false;
  }
}

/** Stops the open commands `picked` accepts, and returns whether each is known to have ended. */
export async function interruptCommands(host: ToolHost, picked: (op: OpenCommandOperation) => boolean) {
  const commands = openCommands(host.store).filter(picked);

  if (commands.length === 0) return true;
  const sandbox = await toolWorkspace(host);
  const results = await Promise.all(commands.map((op) => interruptCommand(host, sandbox, op)));

  return results.every(Boolean);
}

/**
 * The open commands, and which of them Pi no longer owns. They are read first: almost always there are none, and then
 * no conversation's live state is scanned. A record is saved only once Pi owns its task, so reading the records before
 * the owners can't take a new one for an orphan.
 */
async function openWithOwners(host: ToolHost) {
  const operations = openCommands(host.store);

  if (operations.length === 0) return [];
  const owned = await liveTaskIds(host);

  return operations.map((op) => ({ ...op, orphan: !owned.includes(op.nativeTaskId) }));
}

async function commandBlocker(host: ToolHost) {
  const open = await openWithOwners(host);

  return open.find(({ record, orphan }) => orphan || record.kind === 'uncertain' || record.cancelRequested);
}

export async function hasUnresolvedCommands(host: ToolHost): Promise<boolean> {
  return (await commandBlocker(host)) !== undefined;
}

// Called outside any admission. Pi has already moved on from these, so stop them and never start a replacement.
export async function reconcileCommands(host: ToolHost): Promise<void> {
  const orphans = (await openWithOwners(host)).filter((op) => op.orphan).map((op) => op.nativeTaskId);
  await interruptCommands(host, (op) => orphans.includes(op.nativeTaskId));
}

export async function commandRunState(host: ToolHost): Promise<Session['run'] | undefined> {
  const operation = await commandBlocker(host);

  if (!operation) return undefined;

  return {
    kind: 'uncertain',
    runId: operation.runId,
    operationId: operation.messageOperationId,
    reason: unresolvedReason,
  };
}

/**
 * Stops commands Pi no longer owns, so no read route has to. It keeps checking while a command is open: a running
 * command still owned by Pi stays open. No Pi commit follows a command it closes, so `changed` tells the session's
 * streams and its list row.
 */
export const commandReconciler = (env: ToolHost['env'], host: () => ToolHost, changed: () => void) =>
  new Job({
    name: 'command-reconciler',
    async step() {
      const { store } = host();
      const before = openCommands(store).length;
      await reconcileCommands(host());
      const open = openCommands(store).length;

      if (open !== before) changed();

      return open > 0;
    },
    everyMs: env.COMMAND_RECONCILE_MS,
  });
