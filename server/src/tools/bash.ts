import { runCommand } from '../commands/run.ts';
import { bashParameters, shellInput } from '../commands/shell-input.ts';
import { commandPrefix, type ShellProgress } from '../commands/supervisor.ts';
import type { Diagnostic } from '../harness/entries.ts';
import { keepLines, OUTPUT_LIMITS, truncated } from '../harness/output.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { toolDescriptions } from '../prompts/index.ts';

/** The end of a command's output, and what the model is told of the rest, which is in a file in the sandbox. */
function shown({ identity, output, outputBytes, outputNewlines }: ShellProgress) {
  const { text } = keepLines(output, 'tail');
  const lines = outputNewlines + (output !== '' && !output.endsWith('\n') ? 1 : 0);

  if (outputBytes <= OUTPUT_LIMITS.bytes && lines <= OUTPUT_LIMITS.lines) return { text, diagnostics: [] };
  const path = `${commandPrefix(identity)}.log`;

  return {
    text,
    path,
    diagnostics: [
      { severity: 'info', code: 'full_output', message: `Full output: ${path}` } satisfies Diagnostic,
      truncated('end', { lines, bytes: outputBytes }, text),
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

/** Why the result is an error, or undefined for a command that did what it was asked. */
function problem(progress: Extract<ShellProgress, { kind: 'exited' }>, timeout: number | undefined) {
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
    async execute(args, call) {
      const sandbox = await toolWorkspace(host, call.signal);
      const input = shellInput(args, await sandbox.root());
      const warnings: Diagnostic[] = [];

      const { progress, failure } = await runCommand(host, sandbox, input, call, {
        warn: (diagnostic) => warnings.push(diagnostic),
        onProgress: (seen) => call.progress({ output: keepLines(seen.output, 'tail').text, details: detailsOf(seen) }),
      });

      const { text, path, diagnostics } = progress ? shown(progress) : { text: '', diagnostics: [] };
      const wrong = failure === undefined ? problem(progress, args.timeout) : error(failure);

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
        diagnostics: [...warnings, ...diagnostics, ...(wrong ? [wrong] : [])],
      };
    },
  });
