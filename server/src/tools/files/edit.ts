import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { z } from 'zod';

import { type ToolHost, toolWorkspace } from '../../harness/tool-host.ts';
import { defineTool } from '../../harness/tools.ts';
import { toolDescriptions } from '../../prompts/index.ts';
import { FileError, MAX_FILE_BYTES } from '../../sandboxes/provider.ts';
import { applyEdits } from './apply-edits.ts';
import { brief, findFile } from './paths.ts';
import { syntaxNotes } from './syntax.ts';
import { assertCommandsResolved, type FileTurns } from './write.ts';

const Edit = z.object({
  oldText: z
    .string()
    .describe(
      'Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.',
    ),
  newText: z.string().describe('Replacement text for this targeted edit.'),
});

const parameters = z.object({
  path: z.string().describe('Path to the file to edit (relative or absolute)'),
  edits: z
    .array(Edit)
    .min(1, 'edits must contain at least one replacement')
    .describe(
      'One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.',
    ),
});

type Arguments = Parameters<NonNullable<Parameters<typeof defineTool>[0]['prepare']>>[0];

function parsed(text: string): Arguments[string] {
  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    return text;
  }
}

/** Mends what models send instead of a list: the edits as JSON text, one edit alone, or its two texts beside the path. */
function mended({ edits, oldText, newText, ...rest }: Arguments): Arguments {
  const given = (typeof edits === 'string' ? parsed(edits) : edits) ?? [];
  const beside = typeof oldText === 'string' && typeof newText === 'string' ? [{ oldText, newText }] : [];

  return { ...rest, edits: [given, beside].flat() };
}

/** The file as text. Any other encoding would lose characters far from the edit when the file is written back. */
function textOf(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Could not edit file: ${path}. It is not UTF-8 text; change it with bash.`);
  }
}

export const editTool = (host: ToolHost, turns: FileTurns) =>
  defineTool({
    name: 'edit',
    description: toolDescriptions.edit,
    parameters,
    prepare: mended,
    async execute({ path: given, edits }, { signal }) {
      assertCommandsResolved(host);
      const sandbox = await toolWorkspace(host, signal);

      const refused = (path: string) => (error: unknown) => {
        const code = error instanceof FileError ? error.code : 'unknown';
        throw new Error(`Could not edit file: ${path}. Error code: ${code}.`, { cause: error });
      };

      const { path, absolute, info } = await findFile(sandbox, given, signal).catch(refused(given));
      if (info.kind === 'directory') throw new Error(`Could not edit file: ${path}. Path is not a file.`);
      if (info.size > MAX_FILE_BYTES)
        throw new Error(`Could not edit file: ${path}. It is over 5 MiB; change it with bash.`);

      return turns.take(async () => {
        signal.throwIfAborted();
        const bytes = await sandbox.readBytes(absolute, brief(signal)).catch(refused(path));
        const { before, after, content } = applyEdits(textOf(bytes, path), edits, path);
        signal.throwIfAborted();
        await sandbox.write(absolute, content, brief(signal)).catch(refused(path));

        const patch = createTwoFilesPatch(path, path, before, after, undefined, undefined, {
          context: 4,
          headerOptions: FILE_HEADERS_ONLY,
        });

        const lines = before.split('\n');
        const firstChangedLine = after.split('\n').findIndex((line, index) => line !== lines[index]) + 1;

        return {
          output: `Successfully replaced ${edits.length} block(s) in ${path}.`,
          // Lines cut from the end change none that is left.
          details: { patch, firstChangedLine: firstChangedLine || after.split('\n').length },
          diagnostics: host.env.HARNESS_TRY.includes('checks')
            ? await syntaxNotes(sandbox, absolute, after, before)
            : [],
        };
      });
    },
  });
