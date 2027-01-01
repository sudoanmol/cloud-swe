import { Buffer } from 'node:buffer';

import { z } from 'zod';

import { imageType } from '../../attachments/model-copy.ts';
import type { Diagnostic } from '../../harness/entries.ts';
import { formatSize, keepLines, OUTPUT_LIMITS } from '../../harness/output.ts';
import { startOf, type ToolHost, workspaceWithFiles } from '../../harness/tool-host.ts';
import { defineTool, type ToolOutput } from '../../harness/tools.ts';
import { toolDescriptions } from '../../prompts/index.ts';
import { MAX_FILE_BYTES } from '../../sandboxes/provider.ts';
import { brief, findFile, reasonOf } from './paths.ts';

/** The image as it is, whatever its size: what the model is shown is made when the result is stored. */
function readImage(path: string, type: string, bytes: Buffer): ToolOutput {
  return {
    output: [{ type: 'image', data: bytes.toString('base64'), mimeType: type }],
    diagnostics: [{ severity: 'info', code: 'image', message: `Read image file ${path} [${type}].` }],
  };
}

function readText(path: string, bytes: Buffer, { offset, limit }: { offset?: number; limit?: number }): ToolOutput {
  if (bytes.includes(0)) throw new Error(`${path} is not a text file. Look at it with bash.`);
  const lines = new TextDecoder().decode(bytes).split('\n');
  // The newline at a file's end starts no line.
  const count = lines.length > 1 && lines.at(-1) === '' ? lines.length - 1 : lines.length;
  const start = Math.max(1, offset ?? 1);

  if (start > count) throw new Error(`Offset ${offset} is beyond end of file (${count} lines total)`);
  const end = Math.min(count, limit === undefined ? count : start - 1 + limit);
  const kept = keepLines(lines.slice(start - 1, end === count ? undefined : end).join('\n'), 'head');
  const answer = (diagnostics: Diagnostic[]) => ({ output: kept.text, diagnostics });

  if (kept.limit && kept.lines === 0) {
    const [size, shown] = [Buffer.byteLength(lines[start - 1] ?? ''), Buffer.byteLength(kept.text)];
    const message = `Line ${start} is ${formatSize(size)}, exceeds the ${formatSize(OUTPUT_LIMITS.bytes)} limit; showing its first ${formatSize(shown)}. Use bash: sed -n '${start}p' ${path} | tail -c +${shown + 1}`;

    return answer([{ severity: 'warn', code: 'truncated', message }]);
  }

  if (kept.limit) {
    const last = start + kept.lines - 1;
    const why = kept.limit === 'bytes' ? ` (${formatSize(OUTPUT_LIMITS.bytes)} limit)` : '';
    const message = `Showing lines ${start}-${last} of ${count}${why}. Use offset=${last + 1} to continue.`;

    return answer([{ severity: 'info', code: 'truncated', message }]);
  }

  if (end === count) return answer([]);

  return answer([
    { severity: 'info', message: `${count - end} more lines in file. Use offset=${end + 1} to continue.` },
  ]);
}

/** A file of the sandbox, whole. Throws what the model is told when it can't be read. */
export async function readWhole(host: ToolHost, given: string, signal: AbortSignal) {
  const sandbox = await workspaceWithFiles(host, signal);

  const start = await startOf(host, sandbox);

  const { path, absolute, info } = await findFile(sandbox, start, given, signal).catch((error: unknown) => {
    throw new Error(reasonOf(error, given), { cause: error });
  });

  if (info.kind === 'directory') throw new Error('Expected a regular text file');
  if (info.size > MAX_FILE_BYTES) throw new Error('File is over 5 MiB; read parts of it with bash');

  const bytes = await sandbox.readBytes(absolute, brief(signal)).then(
    (read) => Buffer.from(read),
    (error: unknown) => {
      throw new Error(reasonOf(error, path), { cause: error });
    },
  );

  return { path, bytes };
}

export const readTool = (host: ToolHost) =>
  defineTool({
    name: 'read',
    description: toolDescriptions.read,
    parameters: z.object({
      path: z.string().describe('Path to the file to read (relative or absolute)'),
      offset: z.int().min(0).optional().describe('Line number to start reading from (1-indexed)'),
      limit: z.int().min(1).optional().describe('Maximum number of lines to read'),
    }),
    // It changes nothing, so one that a restart cut short, or that still waited for its sandbox, runs again.
    replay: 'safe',
    async execute({ path: given, ...range }, { signal }) {
      const { path, bytes } = await readWhole(host, given, signal);
      const type = imageType(bytes);

      return type ? readImage(path, type, bytes) : readText(path, bytes, range);
    },
  });
