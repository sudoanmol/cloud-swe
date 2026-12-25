import type { Session } from '@cloud-swe/protocol';
import { Effect } from 'effect';

import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import {
  type CommandOperation,
  isOpen,
  moveCommand,
  type OpenCommandOperation,
  openCommands,
  pollCommand,
  writeCancelMarker,
} from './records.ts';
import { type CommandEvent, stoppingLimits, UNRESOLVED } from './state.ts';

type StoppedBy = Extract<CommandEvent, { kind: 'stop_asked' }>['by'];

async function interruptCommand(
  host: ToolHost,
  sandbox: Sandbox,
  { call }: CommandOperation,
  by: StoppedBy,
): Promise<boolean> {
  const operation = moveCommand(host, call, { kind: 'stop_asked', by });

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
    moveCommand(host, call, { kind: 'unresolved' });

    return false;
  }
}

/** Stops the open commands `picked` accepts, and returns whether each is known to have ended. */
export async function interruptCommands(host: ToolHost, by: StoppedBy, picked: (op: OpenCommandOperation) => boolean) {
  const commands = openCommands(host.store).filter(picked);

  if (commands.length === 0) return true;
  const sandbox = await toolWorkspace(host);
  const results = await Promise.all(commands.map((op) => interruptCommand(host, sandbox, op, by)));

  return results.every(Boolean);
}

/** What says how a session's commands stand. */
export type CommandsHost = Pick<ToolHost, 'store' | 'transcript'>;

/** Whether the call that started a command has its result, so nothing waits for the command any more. */
const isOrphan = ({ transcript }: CommandsHost, { call }: OpenCommandOperation) => !transcript.unanswered(call);

const isUnresolved = (host: CommandsHost, op: OpenCommandOperation) =>
  op.record.kind === 'uncertain' || op.record.stoppedBy !== null || isOrphan(host, op);

const commandBlocker = (host: CommandsHost) => openCommands(host.store).find((op) => isUnresolved(host, op));

export const hasUnresolvedCommands = (host: CommandsHost): boolean => commandBlocker(host) !== undefined;

/** Whether a tool call still waits for a command, which nobody stopped or gave up. */
export const hasAwaitedCommand = (host: CommandsHost): boolean =>
  openCommands(host.store).some((op) => !isUnresolved(host, op));

/** Stops the commands nothing waits for. A replacement is never started. */
export async function reconcileCommands(host: ToolHost): Promise<void> {
  await interruptCommands(host, 'server', (op) => isOrphan(host, op));
}

export function commandRunState(host: CommandsHost): Session['run'] | undefined {
  const operation = commandBlocker(host);

  return (
    operation && {
      kind: 'uncertain',
      runId: operation.runId,
      operationId: operation.messageOperationId,
      reason: UNRESOLVED,
    }
  );
}

/**
 * Stops the commands no tool call waits for, so no read route has to. It keeps checking while a command is open: one
 * that is waited for stays open. Nothing else tells of a command it closes, so `changed` does.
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
