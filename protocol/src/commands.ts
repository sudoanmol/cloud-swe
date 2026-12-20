/**
 * Path: protocol/src/commands.ts
 * Used by: protocol/src/index.ts.
 * Purpose: The durable record of a remote shell command, kept by the server to reconcile a command whose outcome is unknown.
 */

import { z } from 'zod';

import { OperationId, Timestamp, WorkspaceId } from './primitives.ts';

// Internal reconciliation record, not a public shell-execution endpoint.
export const CommandIdentity = z.strictObject({ workspaceId: WorkspaceId, operationId: OperationId });

export const CommandStopBy = z.enum(['agent', 'user', 'system']);

export type CommandStopBy = z.infer<typeof CommandStopBy>;

export const CommandLostCause = z.enum(['sandbox_deleted', 'silent', 'unconfirmed']);

export type CommandLostCause = z.infer<typeof CommandLostCause>;

const commandOutput = { output: z.string().max(8192), outputBytes: z.number().int().nonnegative() };

// Only open commands can be stopped or watched for liveness; terminal variants cannot represent either.
const openCommand = {
  identity: CommandIdentity,
  stop: CommandStopBy.nullable(),
  heartbeat: z.int().nonnegative(),
  lastSeenAt: z.number().nonnegative(),
  ...commandOutput,
};

export const OpenCommandRecord = z.discriminatedUnion('kind', [
  z.strictObject({ ...openCommand, kind: z.literal('prepared') }),
  z.strictObject({ ...openCommand, kind: z.literal('running') }),
  z.strictObject({ ...openCommand, kind: z.literal('uncertain'), reason: z.string().min(1) }),
]);

export const CommandRecord = z.discriminatedUnion('kind', [
  ...OpenCommandRecord.options,
  z.strictObject({
    kind: z.literal('not_started'),
    identity: CommandIdentity,
    reason: z.string().min(1),
    endedAt: Timestamp,
  }),
  z.strictObject({
    ...commandOutput,
    kind: z.literal('exited'),
    identity: CommandIdentity,
    exitCode: z.int(),
    termination: z.enum(['exit', 'cancelled', 'timeout']),
    stoppedBy: CommandStopBy.nullable(),
    endedAt: Timestamp,
  }),
  // The supervisor is gone or never ran. A cancel marker stops a late start, but work it began may have happened.
  z.strictObject({
    ...commandOutput,
    kind: z.literal('lost'),
    identity: CommandIdentity,
    cause: CommandLostCause,
    reason: z.string().min(1),
    endedAt: Timestamp,
  }),
]);

export type CommandRecord = z.infer<typeof CommandRecord>;
