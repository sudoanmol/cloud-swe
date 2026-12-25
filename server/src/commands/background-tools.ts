import { BACKGROUND_LIMITS, BackgroundCommandId } from '@cloud-swe/protocol/background';
import { z } from 'zod';

import type { Diagnostic } from '../harness/entries.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { text } from '../lib/tool-result.ts';
import {
  backgroundCommandView,
  backgroundOutput,
  listBackground,
  refreshOpenBackground,
  startBackground,
  stopBackground,
  stopWaitMs,
} from './background.ts';
import { outputSlice, type SliceLimit } from './output-slice.ts';
import { bashParameters, shellInput } from './shell-input.ts';
import { UNRESOLVED } from './state.ts';
import { commandPrefix, type ShellProgress } from './supervisor.ts';

// The model gets the first 51,200 bytes and 2,000 lines of a tool's answer, whole lines only. One bash_output read stays under
// both with room for its first line and its last, so the text arrives whole and the next offset is never cut off.
const READ: SliceLimit = { bytes: 50_000, lines: 1_990 };
const START = `Start a bash command in the background, in the current working directory, and return at once with its ID. Use it for anything that keeps running, such as a dev server or a watcher, instead of \`&\`, \`nohup\` or \`setsid\` in bash: those escape stop and are not tracked. The command keeps running after your turn ends; read it with bash_output and stop it with bash_stop. A paused sandbox freezes it and a resumed one continues it. At most ${BACKGROUND_LIMITS.running} run at once. Optionally provide a timeout in seconds.`;
const OUTPUT = `Read a background command's state and output. Give \`offset\` (a byte position in all its output) to read only what came after an earlier read; each answer ends with the next offset. Without \`offset\` it returns the newest output. Without \`id\` it lists the session's background commands, newest first.`;

const stop = (ms: number) =>
  `Stop a background command and its child processes, waiting up to ${Math.round(ms / 1000)} seconds to confirm. Stopping one that already ended changes nothing.`;

const describe = (command: ReturnType<typeof backgroundCommandView>) => {
  switch (command.state) {
    case 'starting':
      return 'starting';
    case 'running':
      return command.stopping ? 'running, stop requested' : 'running';
    case 'exited':
      return command.termination === 'exit'
        ? `exited with code ${command.exitCode}`
        : `${command.termination === 'timeout' ? 'timed out' : `stopped by the ${command.stoppedBy ?? 'system'}`} (code ${command.exitCode})`;
    case 'lost':
      return `lost: ${command.reason}`;
  }
};

const line = (command: ReturnType<typeof backgroundCommandView>) =>
  `${command.id} — ${describe(command)} — started ${command.startedAt} — ${command.command}`;

/** Where all of its output is, also once the server has forgotten the command. */
const logOf = ({ identity }: Pick<ShellProgress, 'identity'>) => `${commandPrefix(identity)}.log`;

const idParameter = z.string().describe('The background command ID bash_background returned');

export function backgroundTools(host: ToolHost) {
  const start = defineTool({
    name: 'bash_background',
    description: START,
    parameters: bashParameters,
    // The command's ID derives from this call, so a replay finds it and never starts it again.
    replay: 'safe',
    async execute(args, call) {
      const sandbox = await toolWorkspace(host, call.signal);
      const input = shellInput(args, await sandbox.root());
      const diagnostics: Diagnostic[] = [];
      const started = await startBackground(host, sandbox, input, call, (warning) => diagnostics.push(warning));

      if (started === 'limit')
        return text(
          `${BACKGROUND_LIMITS.running} background commands are already running in this session. Stop one with bash_stop first.`,
          true,
        );

      if (started === 'blocked') return text(UNRESOLVED, true);

      const command = backgroundCommandView(started);
      const { output } = started.record;

      return {
        output: `Background command ${command.id}: ${describe(command)}.${output ? `\nOutput so far:\n${output}` : ''}\nRead it with bash_output and stop it with bash_stop.`,
        details: { log: logOf(started.record) },
        diagnostics,
      };
    },
  });

  const output = defineTool({
    name: 'bash_output',
    description: OUTPUT,
    parameters: z.object({
      id: idParameter.optional(),
      offset: z.int().min(0).optional().describe('Read from this byte of the output'),
    }),
    replay: 'safe',
    async execute(args, { signal }) {
      if (args.id === undefined) {
        // The sandbox runs during a tool call, so the list is current; a failed refresh lists what was last seen.
        await refreshOpenBackground(host, await toolWorkspace(host, signal));
        const rows = listBackground(host.store);

        return text(
          rows.length === 0
            ? 'No background commands.'
            : rows.map((row) => line(backgroundCommandView(row))).join('\n'),
        );
      }

      const id = BackgroundCommandId.safeParse(args.id);

      const read = id.success ? await backgroundOutput(host, await toolWorkspace(host, signal), id.data) : undefined;

      if (!read) return text(`No background command has the ID ${args.id}.`, true);
      const slice = outputSlice(read.window, read.outputBytes, args.offset, READ);
      const command = backgroundCommandView(read.row);

      const log = logOf(read.row.record);

      const skipped =
        slice.skippedBytes > 0
          ? ` The ${slice.skippedBytes} bytes before it are no longer kept here; the full log is ${log}.`
          : '';

      return {
        output: `${command.id}: ${describe(command)}. Output bytes ${slice.offset}–${slice.end} of ${slice.outputBytes}.${skipped}\n${slice.text}\nNext offset: ${slice.end}`,
        details: { log },
      };
    },
  });

  const stopTool = defineTool({
    name: 'bash_stop',
    description: stop(stopWaitMs(host.env)),
    parameters: z.object({ id: idParameter }),
    replay: 'safe',
    async execute(args, { signal }) {
      const id = BackgroundCommandId.safeParse(args.id);

      const row = id.success
        ? await stopBackground(host, await toolWorkspace(host, signal), id.data, 'agent')
        : undefined;

      if (!row) return text(`No background command has the ID ${args.id}.`, true);

      return text(`${row.id}: ${describe(backgroundCommandView(row))}.`);
    },
  });

  return [start, output, stopTool];
}
