import { z } from 'zod';

import { invalid } from '../lib/tool-result.ts';
import { ShellInput } from './supervisor.ts';

const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

// The longest a call waits for a command. Its end wakes the agent, so there is no need to wait longer.
export const MAX_WAIT_SECONDS = 600;

/** What a model says of a command, to run or to start in the background. */
export const commandParameters = z.object({
  command: z.string().describe('Bash command to execute'),
  timeout: z.number().optional().describe('Timeout in seconds (optional, no default timeout)'),
});

/** A command as the supervisor takes it. Throws what to tell the model when it can't be one. */
export function shellInput({ command, timeout }: z.output<typeof commandParameters>, cwd: string): ShellInput {
  if (timeout !== undefined && timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
  if (timeout !== undefined && timeout > MAX_TIMEOUT_SECONDS)
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);

  const input = ShellInput.safeParse({ command, cwd, timeoutSeconds: timeout });
  if (!input.success) throw new Error(invalid(input.error));

  return input.data;
}
