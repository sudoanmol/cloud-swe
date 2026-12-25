import { OperationId, WorkspaceId } from '@cloud-swe/protocol';
import { z } from 'zod';

import { quote } from '../lib/text.ts';
import type { Sandbox } from '../sandboxes/index.ts';

// Internal reconciliation record, not a public shell-execution endpoint.
export const CommandIdentity = z.strictObject({ workspaceId: WorkspaceId, operationId: OperationId });

export type CommandIdentity = z.infer<typeof CommandIdentity>;

// Bounds on what is sent and stored. The tools' own parameters say what a model may ask for.
export const ShellInput = z.strictObject({
  command: z.string().min(1).max(16_000),
  // Absent means the command runs until it exits. The bound is Node's setTimeout limit (~23 days).
  timeoutSeconds: z.number().positive().max(2_000_000).optional(),
  cwd: z.string().min(1).max(4096),
});

export type ShellInput = z.infer<typeof ShellInput>;

const progress = {
  identity: CommandIdentity,
  // The tail of the output the supervisor keeps, starting on a character boundary.
  output: z.string().max(64_000),
  outputBytes: z.number().int().nonnegative(),
  // Newlines in all output.
  outputNewlines: z.int().nonnegative(),
};

export const ShellProgress = z.discriminatedUnion('kind', [
  z.strictObject({ ...progress, kind: z.literal('running'), heartbeat: z.int().nonnegative() }),
  z.strictObject({
    ...progress,
    kind: z.literal('exited'),
    exitCode: z.int(),
    termination: z.enum(['exit', 'cancelled', 'timeout']),
  }),
]);

export type ShellProgress = z.infer<typeof ShellProgress>;

/** Where a sandbox keeps what it knows of a command: each of its files is this and an ending. */
export const commandPrefix = ({ records }: Pick<Sandbox, 'records'>, { workspaceId, operationId }: CommandIdentity) =>
  `${records}/cloud-swe-${workspaceId}-${operationId}`;

/**
 * Runs a command under `cswe-exec supervise` (sandbox-host/guest/src/supervise.rs), one process for each command. It
 * claims the ID first, so a command that is sent twice runs once. `envPath` is the session's env file
 * (environments/sync.ts); its values join the command's environment.
 */
export function supervisorCommand(
  sandbox: Pick<Sandbox, 'records'>,
  identity: CommandIdentity,
  input: ShellInput,
  envPath?: string,
): string {
  // Half an emoji can't be sent.
  const command = input.command.toWellFormed();
  const intent = { identity, ...input, command, prefix: commandPrefix(sandbox, identity), envPath };

  return 'cswe-exec supervise ' + quote(JSON.stringify(intent));
}
