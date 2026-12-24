import { BACKGROUND_LIMITS, BackgroundCommandId } from '@cloud-swe/protocol/background';
import { defineTool } from '@earendil-works/pi-durable';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import { int, obj, opt, str } from '@earendil-works/pi-schema';

import { type ToolHost, toolWorkspace } from '../core/tool-host.ts';
import { invalid, text } from '../lib/tool-result.ts';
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
import { unresolvedReason } from './records.ts';
import { commandPrefix, ShellInput } from './supervisor.ts';

// Pi keeps the first 51,200 bytes and 2,000 lines of a tool's answer, whole lines only. One bash_output read stays under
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

const idParameter = str({ description: 'The background command ID bash_background returned' });

export function backgroundTools(host: ToolHost) {
  const bash = createBashTool();

  const start = defineTool({
    name: 'bash_background',
    description: START,
    parameters: bash.parameters,
    // The command's ID derives from this call, so a replay finds it and never starts it again.
    replay: 'safe',
    async execute(args, api, context) {
      const sandbox = await toolWorkspace(host, context.abortSignal);

      const input = ShellInput.safeParse({
        command: args.command,
        cwd: await sandbox.root(),
        timeoutSeconds: args.timeout,
      });

      if (!input.success) return text(invalid(input.error), true);

      const started = await startBackground(host, sandbox, api, input.data, context.abortSignal);

      if (started === 'limit')
        return text(
          `${BACKGROUND_LIMITS.running} background commands are already running in this session. Stop one with bash_stop first.`,
          true,
        );

      if (started === 'blocked') return text(unresolvedReason, true);

      const command = backgroundCommandView(started);
      const { output } = started.record;

      return text(
        `Background command ${command.id}: ${describe(command)}.${output ? `\nOutput so far:\n${output}` : ''}\nRead it with bash_output and stop it with bash_stop.`,
      );
    },
  });

  const output = defineTool({
    name: 'bash_output',
    description: OUTPUT,
    parameters: obj({
      id: opt(idParameter),
      offset: opt(int({ minimum: 0, description: 'Read from this byte of the output' })),
    }),
    replay: 'safe',
    async execute(args, _api, { abortSignal }) {
      if (args.id === undefined) {
        // The sandbox runs during a tool call, so the list is current; a failed refresh lists what was last seen.
        await refreshOpenBackground(host, await toolWorkspace(host, abortSignal));
        const rows = listBackground(host.store);

        return text(
          rows.length === 0
            ? 'No background commands.'
            : rows.map((row) => line(backgroundCommandView(row))).join('\n'),
        );
      }

      const id = BackgroundCommandId.safeParse(args.id);

      const read = id.success
        ? await backgroundOutput(host, await toolWorkspace(host, abortSignal), id.data)
        : undefined;

      if (!read) return text(`No background command has the ID ${args.id}.`, true);
      const slice = outputSlice(read.window, read.outputBytes, args.offset, READ);
      const command = backgroundCommandView(read.row);

      const skipped =
        slice.skippedBytes > 0
          ? ` The ${slice.skippedBytes} bytes before it are no longer kept here; the full log is ${commandPrefix(read.row.record.identity)}.log.`
          : '';

      return text(
        `${command.id}: ${describe(command)}. Output bytes ${slice.offset}–${slice.end} of ${slice.outputBytes}.${skipped}\n${slice.text}\nNext offset: ${slice.end}`,
      );
    },
  });

  const stopTool = defineTool({
    name: 'bash_stop',
    description: stop(stopWaitMs(host.env)),
    parameters: obj({ id: idParameter }),
    replay: 'safe',
    async execute(args, _api, { abortSignal }) {
      const id = BackgroundCommandId.safeParse(args.id);

      const row = id.success
        ? await stopBackground(host, await toolWorkspace(host, abortSignal), id.data, 'agent')
        : undefined;

      if (!row) return text(`No background command has the ID ${args.id}.`, true);

      return text(`${row.id}: ${describe(backgroundCommandView(row))}.`);
    },
  });

  return [start, output, stopTool];
}
