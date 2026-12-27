import { Effect } from 'effect';

import type { ToolHost } from '../harness/tool-host.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { sandboxOfCommands } from './background.ts';
import {
  type CommandOperation,
  isOpen,
  moveCommand,
  type OpenCommandOperation,
  openCommands,
  pollCommand,
  writeCancelMarker,
} from './records.ts';
import { type CommandEvent, stoppingLimits } from './state.ts';
import { isOrphan } from './unresolved.ts';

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
  const sandbox = await sandboxOfCommands(host);

  if (!sandbox) return !openCommands(host.store).some(picked);
  const results = await Promise.all(commands.map((op) => interruptCommand(host, sandbox, op, by)));

  return results.every(Boolean);
}

/** Stops the commands nothing waits for. A replacement is never started. */
export async function reconcileCommands(host: ToolHost): Promise<void> {
  await interruptCommands(host, 'server', (op) => isOrphan(host, op));
}
