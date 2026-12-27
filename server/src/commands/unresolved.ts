import type { Session } from '@cloud-swe/protocol';

import type { ToolHost } from '../harness/tool-host.ts';
import { type OpenCommandOperation, openCommands } from './records.ts';
import { UNRESOLVED } from './state.ts';

/** What says how a session's commands stand. */
export type CommandsHost = Pick<ToolHost, 'store' | 'transcript'>;

/** Whether the call that started a command has its result, so nothing waits for the command any more. */
export const isOrphan = ({ transcript }: CommandsHost, { call }: OpenCommandOperation) => !transcript.unanswered(call);

const isUnresolved = (host: CommandsHost, op: OpenCommandOperation) =>
  op.record.kind === 'uncertain' || op.record.stoppedBy !== null || isOrphan(host, op);

const commandBlocker = (host: CommandsHost) => openCommands(host.store).find((op) => isUnresolved(host, op));

export const hasUnresolvedCommands = (host: CommandsHost): boolean => commandBlocker(host) !== undefined;

/** Whether a tool call still waits for a command, which nobody stopped or gave up. */
export const hasAwaitedCommand = (host: CommandsHost): boolean =>
  openCommands(host.store).some((op) => !isUnresolved(host, op));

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
