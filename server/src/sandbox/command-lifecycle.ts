/**
 * Path: server/src/sandbox/command-lifecycle.ts
 * Used by: server/src/sandbox/commands.ts, server/src/sessions/{background,keep-alive,projection,thread,workspace-ready}.ts, server/src/tools/{background,registry}.ts.
 * Purpose: Ends remote commands truthfully: interrupting them, finding what blocks a session, and the job that stops orphans no live Pi tool call owns.
 */

import type { Session } from '@cloud-swe/protocol';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import type { CommandOperation } from '@cloud-swe/protocol/tools';
import { Effect } from 'effect';

import { Job } from '../scheduler.ts';
import { timingSettings } from '../workspaces/settings.ts';
import { endBackgroundOfDeletedSandbox } from './background.ts';
import {
  isOpen,
  markLost,
  markUncertain,
  openCommands,
  pollCommand,
  requestInterruption,
  deletedReason,
  stoppingLimits,
  unresolvedReason,
  writeCancelMarker,
} from './command-records.ts';
import { liveTaskIds, type ToolHost, toolWorkspace } from './host.ts';

export async function interruptCommand(
  host: ToolHost,
  workspace: WorkspaceRecord,
  initial: CommandOperation,
): Promise<boolean> {
  const operation = requestInterruption(host, initial);

  if (!isOpen(operation)) return true;

  try {
    await writeCancelMarker(host, workspace, operation.record.identity);
    const limits = stoppingLimits(host.env);

    const { operation: stopped } = await Effect.runPromise(
      pollCommand(host, workspace, operation, {
        every: '100 millis',
        deadline: `${limits.frozenMs + 3_000} millis`,
        limits,
      }),
    );

    return !isOpen(stopped);
  } catch {
    markUncertain(host, operation);

    return false;
  }
}

export async function interruptCommands(host: ToolHost, messageIds: readonly string[]): Promise<boolean> {
  const commands = openCommands(host.store).filter((op) => messageIds.includes(op.messageOperationId));

  if (commands.length === 0) return true;
  const workspace = await toolWorkspace(host);
  const results = await Promise.all(commands.map((op) => interruptCommand(host, workspace, op)));

  return results.every(Boolean);
}

// Open commands are read first: almost always there are none, and then no conversation's live state is scanned. A record
// is saved only once Pi owns its task, so reading the records before the owners can't take a new one for an orphan.
async function commandBlocker(host: ToolHost) {
  const operations = openCommands(host.store);

  if (operations.length === 0) return undefined;
  const owned = await liveTaskIds(host);

  return operations.find(
    (op) => op.record.kind === 'uncertain' || op.record.cancelRequested || !owned.includes(op.nativeTaskId),
  );
}

export async function hasUnresolvedCommands(host: ToolHost): Promise<boolean> {
  return (await commandBlocker(host)) !== undefined;
}

export async function assertResolvedCommands(host: ToolHost): Promise<void> {
  if (await hasUnresolvedCommands(host)) throw new Error(unresolvedReason);
}

// Called outside any admission. Pi has already moved on from these, so stop them and never start a replacement.
async function reconcileCommands(host: ToolHost): Promise<void> {
  const operations = openCommands(host.store);

  if (operations.length === 0) return;
  const owned = await liveTaskIds(host);
  const orphans = operations.filter((op) => !owned.includes(op.nativeTaskId));

  if (orphans.length === 0) return;
  const workspace = await toolWorkspace(host);
  await Promise.all(orphans.map((operation) => interruptCommand(host, workspace, operation)));
}

/**
 * The sandbox was deleted, so every open command's process is gone, background ones included. They end now,
 * truthfully. Returns whether a background command ended, which no Pi commit reports.
 */
export function endCommandsOfDeletedSandbox(host: ToolHost): boolean {
  for (const operation of openCommands(host.store)) markLost(host, operation, deletedReason);

  return endBackgroundOfDeletedSandbox(host);
}

/**
 * Resolve orphans before admitting new work, without letting a slow sandbox hold the request open.
 * Whatever is still unresolved keeps blocking admission, and the session's reconcile job retries it.
 */
export const reconcileWithin = (host: ToolHost, ms: number): Promise<void> =>
  Effect.tryPromise(() => reconcileCommands(host)).pipe(Effect.timeout(ms), Effect.ignore, Effect.runPromise);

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
    everyMs: timingSettings(env).commandReconcileMs,
  });
