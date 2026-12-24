import { BACKGROUND_LIMITS, BackgroundCommandId } from '@cloud-swe/protocol/background';
import { z } from 'zod';

import type { Diagnostic } from '../harness/entries.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { text } from '../lib/tool-result.ts';
import { backgroundCommandView, describe, isOpenRow, listBackground, readBackground } from './background-store.ts';
import {
  awaitEnd,
  backgroundOutput,
  refreshBackgrounds,
  startBackground,
  stopBackground,
  stopWaitMs,
} from './background.ts';
import { outputSlice, type SliceLimit } from './output-slice.ts';
import { commandParameters, MAX_WAIT_SECONDS, shellInput } from './shell-input.ts';
import { UNRESOLVED } from './state.ts';
import { commandPrefix } from './supervisor.ts';
import { heard, readBy } from './wakes.ts';

// The model gets the first 51,200 bytes and 2,000 lines of a tool's answer, whole lines only. One bash_output read stays under
// both with room for its first line and its last, so the text arrives whole and the next offset is never cut off.
const READ: SliceLimit = { bytes: 50_000, lines: 1_990 };
const START = `Start a bash command in the background, in the current working directory, and return at once with its ID. Use it for anything that keeps running, such as a dev server or a watcher, instead of \`&\`, \`nohup\` or \`setsid\` in bash: those escape stop and are not tracked. The command keeps running after your turn ends; read it with bash_output and stop it with bash_stop. The sandbox pauses soon after your turn and freezes it, and continues it when it resumes. With \`wake\`, for a command that ends, the sandbox stays awake and you are woken when it does. At most ${BACKGROUND_LIMITS.running} run at once. Optionally provide a timeout in seconds.`;
const OUTPUT = `Read a background command's state and output. Give \`offset\` (a byte position in all its output) to read only what came after an earlier read; each answer ends with the next offset. Without \`offset\` it returns the newest output. With \`wait\` it returns when the command ends or that time is up. Wait for what should end within a few minutes. For what takes longer, end your turn: you are woken for a command that went on after bash returned, and for one you started with \`wake\`. Don't look again and again. Without \`id\` it lists the session's background commands, newest first.`;

const stop = (ms: number) =>
  `Stop a background command and its child processes, waiting up to ${Math.round(ms / 1000)} seconds to confirm. Stopping one that already ended changes nothing.`;

const line = (command: ReturnType<typeof backgroundCommandView>) =>
  `${command.id} — ${describe(command)} — started ${command.startedAt} — ${command.command}`;

const idParameter = z.string().describe('The background command ID bash_background returned');

export function backgroundTools(host: ToolHost) {
  const start = defineTool({
    name: 'bash_background',
    description: START,
    parameters: commandParameters.extend({
      wake: z.boolean().default(false).describe('Wake you when it ends. Not for a dev server, which never does'),
    }),
    // The command's ID derives from this call, so a replay finds it and never starts it again.
    replay: 'safe',
    async execute(args, call) {
      const sandbox = await toolWorkspace(host, call.signal);
      const input = shellInput(args, await sandbox.root());
      const diagnostics: Diagnostic[] = [];
      const started = await startBackground(host, sandbox, input, call, {
        wakes: args.wake,
        warn: (warning) => diagnostics.push(warning),
      });

      if (started === 'limit')
        return text(
          `${BACKGROUND_LIMITS.running} background commands are already running in this session. Stop one with bash_stop first.`,
          true,
        );

      if (started === 'blocked') return text(UNRESOLVED, true);

      heard(host, started);
      const command = backgroundCommandView(started);
      const { output } = started.record;

      const told =
        started.wakeAt === null
          ? '\nYou are not woken for it: you have gone on for too long without the user.'
          : '\nYou are woken when it ends.';

      return {
        output: `Background command ${command.id}: ${describe(command)}.${output ? `\nOutput so far:\n${output}` : ''}\nRead it with bash_output and stop it with bash_stop.${args.wake && isOpenRow(started) ? told : ''}`,
        diagnostics,
      };
    },
  });

  // Waiting longer would let the prompt cache run out, unless something keeps it warm.
  const longest = host.env.HARNESS_TRY.includes('warm') ? MAX_WAIT_SECONDS : 240;

  const output = defineTool({
    name: 'bash_output',
    description: OUTPUT,
    parameters: z.object({
      id: idParameter.optional(),
      offset: z.int().min(0).optional().describe('Read from this byte of the output'),
      wait: z.int().min(1).max(longest).optional().describe('Seconds to wait for the end'),
    }),
    replay: 'safe',
    async execute(args, { ref, signal }) {
      if (args.id === undefined) {
        // The sandbox runs during a tool call, so the list is current; a failed refresh lists what was last seen.
        await refreshBackgrounds(host, await toolWorkspace(host, signal));
        const rows = listBackground(host.store);

        return text(
          rows.length === 0
            ? 'No background commands.'
            : rows.map((row) => line(backgroundCommandView(row))).join('\n'),
        );
      }

      const id = BackgroundCommandId.safeParse(args.id);

      if (!id.success || !readBackground(host.store, id.data))
        return text(`No background command has the ID ${args.id}.`, true);

      readBy(host, id.data, ref);
      const sandbox = await toolWorkspace(host, signal);

      if (args.wait !== undefined) await awaitEnd(host, sandbox, id.data, args.wait * 1000, signal);
      const read = await backgroundOutput(host, sandbox, id.data);

      if (!read) return text(`No background command has the ID ${args.id}.`, true);
      heard(host, read.row);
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
    parameters: z.object({ id: idParameter }),
    replay: 'safe',
    async execute(args, { signal }) {
      const id = BackgroundCommandId.safeParse(args.id);

      const row = id.success
        ? await stopBackground(host, await toolWorkspace(host, signal), id.data, 'agent')
        : undefined;

      if (!row) return text(`No background command has the ID ${args.id}.`, true);
      heard(host, row);

      return text(`${row.id}: ${describe(backgroundCommandView(row))}.`);
    },
  });

  return [start, output, stopTool];
}
