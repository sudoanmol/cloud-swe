import { OperationId, WorkspaceId } from '@cloud-swe/protocol';
import { z } from 'zod';

import { quote } from '../lib/text.ts';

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

/** A file or directory of the server's own in the sandbox's /tmp. */
export const tempPath = (workspaceId: string, name: string) => '/tmp/cloud-swe-' + workspaceId + '-' + name;

export function commandPrefix(identity: CommandIdentity): string {
  return tempPath(identity.workspaceId, identity.operationId);
}

/**
 * Runs a command under `cswe-exec supervise` (sandbox-host/guest/src/supervise.rs), one process for each command. It
 * claims the ID first, so a command that is sent twice runs once. `envPath` is the session's env file
 * (environments/sync.ts); its values join the command's environment.
 */
export function supervisorCommand(identity: CommandIdentity, input: ShellInput, envPath?: string): string {
  // Half an emoji can't be sent.
  const command = input.command.toWellFormed();
  const intent = { identity, ...input, command, prefix: commandPrefix(identity), envPath };

  return 'cswe-exec supervise ' + quote(JSON.stringify(intent));
}
