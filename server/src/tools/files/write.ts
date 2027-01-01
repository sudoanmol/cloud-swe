import { z } from 'zod';

import { UNRESOLVED } from '../../commands/state.ts';
import { hasUnresolvedCommands } from '../../commands/unresolved.ts';
import { startOf, type ToolHost, workspaceWithFiles } from '../../harness/tool-host.ts';
import { defineTool } from '../../harness/tools.ts';
import { oneAtATime } from '../../lib/concurrency.ts';
import { toolDescriptions } from '../../prompts/index.ts';
import { sandboxPath } from '../../sandboxes/index.ts';
import { brief, reasonOf } from './paths.ts';

/**
 * The changes to a sandbox's files happen one after the other, so two calls side by side can't lose each other's, also
 * those of a chat and its subagents. There is one queue for all files, because two paths can be links to the same one.
 */
export const inFileTurn = oneAtATime();

/** A command whose end nobody knows may still be writing, so no file is changed beside it. */
export function assertCommandsResolved(host: ToolHost) {
  if (hasUnresolvedCommands(host)) throw new Error(UNRESOLVED);
}

export const writeTool = (host: ToolHost) =>
  defineTool({
    name: 'write',
    description: toolDescriptions.write,
    parameters: z.object({
      path: z.string().describe('Path to the file to write (relative or absolute)'),
      content: z.string().describe('Content to write to the file'),
    }),
    changesFiles: true,
    async execute({ path, content }, { signal }) {
      assertCommandsResolved(host);
      const sandbox = await workspaceWithFiles(host, signal);
      const absolute = sandboxPath(await startOf(host, sandbox), path);

      return inFileTurn(sandbox.id, async () => {
        signal.throwIfAborted();

        await sandbox.write(absolute, content, brief(signal)).catch((error: unknown) => {
          throw new Error(reasonOf(error, path), { cause: error });
        });

        return { output: `Successfully wrote to ${path}` };
      });
    },
  });
