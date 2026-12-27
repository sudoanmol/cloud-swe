import { z } from 'zod';

import { startInBackground } from '../commands/background-tools.ts';
import { logOf } from '../commands/records.ts';
import { type CommandEnd, runCommand } from '../commands/run.ts';
import { commandParameters, MAX_WAIT_SECONDS, shellPlan } from '../commands/shell-input.ts';
import type { ShellProgress } from '../commands/supervisor.ts';
import type { Diagnostic } from '../harness/entries.ts';
import { keepLines, OUTPUT_LIMITS, truncated } from '../harness/output.ts';
import { through } from '../harness/tool-call.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { toolDescriptions } from '../prompts/index.ts';

// How long a call waits for its command, unless it says otherwise.
const WAIT_SECONDS = 120;

const bashParameters = commandParameters.extend({
  wait: z
    .int()
    .min(1)
    .max(MAX_WAIT_SECONDS)
    .default(WAIT_SECONDS)
    .describe('Seconds to wait before the command goes on in the background, for one you know is slow'),
  background: z.boolean().default(false).describe('Return at once and let it run, for what keeps running'),
  wake: z
    .boolean()
    .default(false)
    .describe('With `background`: wake you when it ends. Not for a dev server, which never does'),
});

/** The end of a command's output, and what the model is told of the rest, which is in a file in the sandbox. */
function shown(host: ToolHost, progress: ShellProgress) {
  const { output, outputBytes, outputNewlines } = progress;
  const { text } = keepLines(output, 'tail');
  const lines = outputNewlines + (output !== '' && !output.endsWith('\n') ? 1 : 0);

  if (outputBytes <= OUTPUT_LIMITS.bytes && lines <= OUTPUT_LIMITS.lines) return { text, diagnostics: [] };
  const path = logOf(host, progress);

  return {
    text,
    diagnostics: [
      { severity: 'info', code: 'full_output', message: `Full output: ${path}` } satisfies Diagnostic,
      truncated('end', { lines, bytes: outputBytes }, text),
    ],
  };
}

const detailsOf = (host: ToolHost, progress: ShellProgress) => ({
  operationId: progress.identity.operationId,
  status: progress.kind,
  outputBytes: progress.outputBytes,
  log: logOf(host, progress),
});

const error = (message: string, code?: string): Diagnostic => ({ severity: 'error', ...(code && { code }), message });

/** What the model is told of a command that goes on without its call. */
const goesOn = (id: string): Diagnostic => ({
  severity: 'info',
  code: 'still_running',
  message: `The command is still running, and goes on as background command ${id}. Don't start it again. You are woken when it ends, so go on with something else, or end your turn if there is nothing else to do. To look in between, use ${through('bash_output', { id })}.`,
});

/** Why the result is an error, or undefined for a command that did what it was asked. */
function problem({ progress, handedOver, failure }: CommandEnd, timeout: number | undefined) {
  if (failure !== undefined) return error(failure);
  if (handedOver !== undefined) return undefined;

  switch (progress.termination) {
    case 'timeout':
      return error(`Command timed out after ${timeout} seconds`);
    case 'cancelled':
      return error('Command aborted');
    case 'exit':
      return progress.exitCode === 0 ? undefined : error(`Command exited with code ${progress.exitCode}`, 'exit_code');
  }
}

export const bashTool = (host: ToolHost) =>
  defineTool({
    name: 'bash',
    description: toolDescriptions.bash,
    parameters: bashParameters,
    // The call that runs again finds the job it started; it never sends the command a second time.
    replay: 'safe',
    async execute({ background, wake, wait, ...args }, call) {
      if (background) return startInBackground(host, { ...args, wake }, call);
      const warnings: Diagnostic[] = [];

      const end = await runCommand(host, () => shellPlan(host, args, call), call, {
        waitMs: wait * 1000,
        warn: (diagnostic) => warnings.push(diagnostic),
        onProgress: (seen) =>
          call.progress({ output: keepLines(seen.output, 'tail').text, details: detailsOf(host, seen) }),
      });

      const { progress, handedOver } = end;

      const { text, diagnostics } = progress ? shown(host, progress) : { text: '', diagnostics: [] };
      const wrong = problem(end, args.timeout);

      return {
        output: text,
        isError: wrong !== undefined,
        ...(progress && { details: detailsOf(host, progress) }),
        ...(progress?.kind === 'exited' && {
          structuredOutput: { exitCode: progress.exitCode },
        }),
        diagnostics: [
          ...warnings,
          ...diagnostics,
          ...(handedOver !== undefined ? [goesOn(handedOver)] : []),
          ...(wrong ? [wrong] : []),
        ],
      };
    },
  });
