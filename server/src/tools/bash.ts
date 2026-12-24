import { z } from 'zod';

import { type CommandEnd, runCommand } from '../commands/run.ts';
import { commandParameters, MAX_WAIT_SECONDS, shellInput } from '../commands/shell-input.ts';
import { commandPrefix, type ShellProgress } from '../commands/supervisor.ts';
import type { Diagnostic } from '../harness/entries.ts';
import { isLong, keepEnds, keepLines, OUTPUT_LIMITS, truncated } from '../harness/output.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { quote } from '../lib/text.ts';
import { toolDescriptions } from '../prompts/index.ts';
import type { Sandbox } from '../sandboxes/index.ts';

// How long a call waits for its command, unless it says otherwise.
const WAIT_SECONDS = 120;

const bashParameters = commandParameters.extend({
  wait: z
    .int()
    .min(1)
    .max(MAX_WAIT_SECONDS)
    .default(WAIT_SECONDS)
    .describe('Seconds to wait before the command goes on in the background, for one you know is slow'),
});

const startOf = async (sandbox: Sandbox, path: string) =>
  (await sandbox.exec(`head -c 8192 ${quote(path)}`, 5000).catch(() => ({ stdout: '' }))).stdout;

/** The end of a command's output, and what the model is told of the rest, which is in a file in the sandbox. */
async function shown(progress: ShellProgress, sandbox: Sandbox, hasBothEnds: boolean) {
  const { identity, output, outputBytes, outputNewlines } = progress;
  const lines = outputNewlines + (output !== '' && !output.endsWith('\n') ? 1 : 0);
  const all = { lines, bytes: outputBytes };
  const path = `${commandPrefix(identity)}.log`;

  if (hasBothEnds) {
    if (!isLong(all)) return { text: output, diagnostics: [] };
    // The supervisor reports the end of a very long output only.
    const isAll = Buffer.byteLength(output) === outputBytes;
    const start = isAll ? output : await startOf(sandbox, path);

    return {
      text: keepEnds(start, output, all),
      path,
      diagnostics: [{ severity: 'info', code: 'truncated', message: `Full output: ${path}` } satisfies Diagnostic],
    };
  }

  const { text } = keepLines(output, 'tail');

  if (outputBytes <= OUTPUT_LIMITS.bytes && lines <= OUTPUT_LIMITS.lines) return { text, diagnostics: [] };

  return {
    text,
    path,
    diagnostics: [
      { severity: 'info', code: 'full_output', message: `Full output: ${path}` } satisfies Diagnostic,
      truncated('end', all, text),
    ],
  };
}

const detailsOf = ({ identity, kind, outputBytes }: ShellProgress) => ({
  operationId: identity.operationId,
  status: kind,
  outputBytes,
  log: `${commandPrefix(identity)}.log`,
});

const error = (message: string, code?: string): Diagnostic => ({ severity: 'error', ...(code && { code }), message });

/** What the model is told of a command that goes on without its call. */
const goesOn = (id: string, wakes: boolean): Diagnostic => ({
  severity: 'info',
  code: 'still_running',
  message: `The command is still running, and goes on as background command ${id}. Don't start it again. ${
    wakes
      ? 'You are woken when it ends, so go on with something else, or end your turn if there is nothing else to do.'
      : 'You are not woken when it ends: you have gone on for too long without the user. Tell them where things stand.'
  }`,
});

/** Why the result is an error, or undefined for a command that did what it was asked. */
function problem({ progress, handedOver, failure }: CommandEnd, timeout: number | undefined) {
  if (failure !== undefined) return error(failure);
  if (handedOver) return undefined;

  switch (progress.termination) {
    case 'timeout':
      return error(`Command timed out after ${timeout} seconds`);
    case 'cancelled':
      return error('Command aborted');
    case 'exit':
      return progress.exitCode === 0 ? undefined : error(`Command exited with code ${progress.exitCode}`, 'exit_code');
  }
}

export const bashTool = (host: ToolHost) => {
  const hasBothEnds = host.env.HARNESS_TRY.includes('head-tail');

  return defineTool({
    name: 'bash',
    description: hasBothEnds ? toolDescriptions.bashEnds : toolDescriptions.bash,
    parameters: bashParameters,
    // The call that runs again finds the job it started; it never sends the command a second time.
    replay: 'safe',
    async execute(args, call) {
      const sandbox = await toolWorkspace(host, call.signal);
      const input = shellInput(args, await sandbox.root());
      const warnings: Diagnostic[] = [];

      const end = await runCommand(host, sandbox, input, call, {
        // A script gets the end: what it leaves behind is stopped with it.
        ...(!call.inScript && { waitMs: args.wait * 1000 }),
        warn: (diagnostic) => warnings.push(diagnostic),
        onProgress: (seen) => call.progress({ output: keepLines(seen.output, 'tail').text, details: detailsOf(seen) }),
      });

      const { progress, handedOver } = end;

      const { text, path, diagnostics } = progress
        ? await shown(progress, sandbox, hasBothEnds)
        : { text: '', diagnostics: [] };
      const wrong = problem(end, args.timeout);

      return {
        output: text,
        isError: wrong !== undefined,
        ...(progress && { details: detailsOf(progress) }),
        ...(progress?.kind === 'exited' && {
          structuredOutput: {
            output: text,
            truncated: path !== undefined,
            ...(path !== undefined && { fullOutputPath: path }),
            exitCode: progress.exitCode,
          },
        }),
        diagnostics: [
          ...warnings,
          ...diagnostics,
          ...(handedOver ? [goesOn(handedOver.id, handedOver.wakes)] : []),
          ...(wrong ? [wrong] : []),
        ],
      };
    },
  });
};
