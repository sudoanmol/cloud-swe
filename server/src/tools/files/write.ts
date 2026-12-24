import { z } from 'zod';

import { hasUnresolvedCommands } from '../../commands/interrupt.ts';
import { UNRESOLVED } from '../../commands/state.ts';
import { type ToolHost, toolWorkspace } from '../../harness/tool-host.ts';
import { defineTool } from '../../harness/tools.ts';
import { toolDescriptions } from '../../prompts/index.ts';
import { brief, placed, reasonOf } from './paths.ts';
import { syntaxNotes } from './syntax.ts';

/**
 * A chat's changes to files happen one after the other, so two calls side by side can't lose each other's. There is one
 * queue for all files, because two paths can be links to the same one.
 */
export class FileTurns {
  #last: Promise<unknown> = Promise.resolve();

  take<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#last.then(work, work);
    this.#last = turn;

    return turn;
  }
}

/** A command whose end nobody knows may still be writing, so no file is changed beside it. */
export function assertCommandsResolved(host: ToolHost) {
  if (hasUnresolvedCommands(host)) throw new Error(UNRESOLVED);
}

export const writeTool = (host: ToolHost, turns: FileTurns) =>
  defineTool({
    name: 'write',
    description: toolDescriptions.write,
    parameters: z.object({
      path: z.string().describe('Path to the file to write (relative or absolute)'),
      content: z.string().describe('Content to write to the file'),
    }),
    async execute({ path, content }, { signal }) {
      assertCommandsResolved(host);
      const sandbox = await toolWorkspace(host, signal);
      const absolute = await placed(sandbox, path);

      return turns.take(async () => {
        signal.throwIfAborted();

        await sandbox.write(absolute, content, brief(signal)).catch((error: unknown) => {
          throw new Error(reasonOf(error, path), { cause: error });
        });

        return {
          output: `Successfully wrote to ${path}`,
          diagnostics: host.env.HARNESS_TRY.includes('checks') ? await syntaxNotes(sandbox, absolute, content) : [],
        };
      });
    },
  });
