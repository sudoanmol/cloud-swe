import { z } from 'zod';

import { startOf, type ToolHost, workspaceWithFiles } from '../harness/tool-host.ts';
import type { ToolCallContext } from '../harness/tools.ts';
import { invalid } from '../lib/tool-result.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { ShellInput } from './supervisor.ts';

const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

// The longest a call waits for a command. Its end wakes the agent, so there is no need to wait longer.
export const MAX_WAIT_SECONDS = 600;

/** A command to start, and the sandbox for it. */
export type Planned = { sandbox: Sandbox; input: ShellInput };

/** What a model says of a command, to run or to start in the background. */
export const commandParameters = z.object({
  command: z.string().describe('Bash command to execute'),
  timeout: z.number().optional().describe('Timeout in seconds (optional, no default timeout)'),
});

/** A command as the supervisor takes it. Throws what to tell the model when it can't be one. */
function shellInput({ command, timeout }: z.output<typeof commandParameters>, cwd: string): ShellInput {
  if (timeout !== undefined && timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
  if (timeout !== undefined && timeout > MAX_TIMEOUT_SECONDS)
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);

  const input = ShellInput.safeParse({ command, cwd, timeoutSeconds: timeout });
  if (!input.success) throw new Error(invalid(input.error));

  return input.data;
}

/** Where the command a model asks for starts: the folder its chat works in. Wakes the sandbox. */
export async function shellPlan(
  host: ToolHost,
  asked: z.output<typeof commandParameters>,
  { signal }: Pick<ToolCallContext, 'signal'>,
): Promise<Planned> {
  const sandbox = await workspaceWithFiles(host, signal);

  return { sandbox, input: shellInput(asked, (await startOf(host, sandbox)).from) };
}
