/**
 * Path: server/src/sandbox/command-lifecycle.ts
 * Used by: server/src/sandbox/commands.ts, server/src/sessions/{background,keep-alive,projection,thread,workspace-ready}.ts, server/src/tools/{background,registry}.ts.
 * Purpose: Ends remote commands truthfully: interrupting them, finding what blocks a session, and the durable job that stops orphans no live Pi tool call owns.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import type { RunState } from '@cloud-swe/protocol';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import type { CommandOperation } from '@cloud-swe/protocol/tools';
import { Effect } from 'effect';

import { PollingJob } from '../polling-job.ts';
import { readMessage, requireSession, threadOfConversation } from '../thread-store.ts';
import { endBackgroundOfDeletedSandbox } from './background.ts';
import {
  commandOperations,
  isOpen,
  markLost,
  markUncertain,
  pollCommand,
  requestInterruption,
  deletedReason,
  STOPPING,
  unresolvedReason,
  writeCancelMarker,
} from './command-records.ts';
import { liveTaskIds, type ToolHost, toolWorkspace } from './host.ts';

export async function interruptCommand(
  host: ToolHost,
  workspace: WorkspaceRecord,
  initial: CommandOperation,
): Promise<boolean> {
  const operation = await requestInterruption(host, initial);

  if (!isOpen(operation)) return true;

  try {
    await writeCancelMarker(host, workspace, operation.record.identity);

    const { operation: stopped } = await Effect.runPromise(
      pollCommand(host, workspace, operation, { every: '100 millis', deadline: '8 seconds', limits: STOPPING }),
    );

    return !isOpen(stopped);
  } catch {
    await markUncertain(host, operation);

    return false;
  }
}

export async function interruptCommands(host: ToolHost, messageIds: readonly string[]): Promise<boolean> {
  const commands = (await commandOperations(host)).filter((op) => messageIds.includes(op.messageOperationId));

  if (commands.length === 0) return true;
  const workspace = await toolWorkspace(host);
  const results = await Promise.all(commands.map((op) => interruptCommand(host, workspace, op)));

  return results.every(Boolean);
}

/**
 * The open commands of the thread that owns `conversationId`, its cut conversations' included: one thread's stuck
 * command must not stop another thread's work. A command whose message is missing counts, to be safe.
 */
async function threadCommands(host: ToolHost, conversationId: string) {
  const session = await requireSession(host.storage);
  const thread = threadOfConversation(session, conversationId).id;
  const commands = await commandOperations(host);
  const owners = await Promise.all(commands.map((op) => readMessage(host.storage, op.messageOperationId)));

  return commands.filter((_, index) => {
    const owner = owners[index]?.receipt.conversationId;

    return owner === undefined || threadOfConversation(session, owner).id === thread;
  });
}

async function commandBlocker(host: ToolHost, conversationId: string) {
  const owned = await liveTaskIds(host);

  return (await threadCommands(host, conversationId)).find(
    (op) => op.record.kind === 'uncertain' || op.record.cancelRequested || !owned.includes(op.nativeTaskId),
  );
}

/** Whether a command of this conversation's thread has an unknown outcome, which blocks the thread's new commands. */
export async function hasUnresolvedCommands(host: ToolHost, conversationId: string): Promise<boolean> {
  return (await commandBlocker(host, conversationId)) !== undefined;
}

export async function assertResolvedCommands(host: ToolHost, conversationId: string): Promise<void> {
  if (await hasUnresolvedCommands(host, conversationId)) throw new Error(unresolvedReason);
}

// Called outside DO admission locks. Pi has already moved on from these, so stop them and never start a replacement.
async function reconcileCommands(host: ToolHost): Promise<void> {
  const owned = await liveTaskIds(host);
  const orphans = (await commandOperations(host)).filter((op) => !owned.includes(op.nativeTaskId));

  if (orphans.length === 0) return;
  const workspace = await toolWorkspace(host);
  await Promise.all(orphans.map((operation) => interruptCommand(host, workspace, operation)));
}

/**
 * The sandbox was deleted, so every open command's process is gone, background ones included. They end now,
 * truthfully. Returns whether a background command ended, which no Pi commit reports.
 */
export async function endCommandsOfDeletedSandbox(host: ToolHost): Promise<boolean> {
  await Promise.all((await commandOperations(host)).map((op) => markLost(host, op, deletedReason)));

  return endBackgroundOfDeletedSandbox(host);
}

/**
 * Resolve orphans before admitting new work, without letting a slow sandbox hold the request open.
 * Whatever is still unresolved keeps blocking admission, and the Thread's reconcile job retries it.
 */
export async function reconcileWithin(host: ToolHost, ms: number): Promise<void> {
  await Promise.race([reconcileCommands(host).catch(() => undefined), sleep(ms)]);
}

/** The run a thread shows while one of its commands has an unknown outcome. */
export async function commandRunState(host: ToolHost, conversationId: string): Promise<RunState | undefined> {
  const operation = await commandBlocker(host, conversationId);

  if (!operation) return undefined;

  return {
    kind: 'uncertain',
    runId: operation.runId,
    operationId: operation.messageOperationId,
    reason: unresolvedReason,
  };
}

/**
 * Stops commands Pi no longer owns from a durable job, so no read route has to. It keeps checking while a command is
 * open: a running command still owned by Pi stays open. No Pi commit follows a command it closes, so `changed` tells
 * the session's streams and its list row.
 */
export const commandReconciler = (host: () => ToolHost, changed: () => void) =>
  new PollingJob({
    capability: 'command-reconciler',
    job: 'reconcile',
    async step() {
      const before = (await commandOperations(host())).length;
      await reconcileCommands(host());
      const open = (await commandOperations(host())).length;

      if (open !== before) changed();

      return open > 0;
    },
    everyMs: () => 5000,
  });
