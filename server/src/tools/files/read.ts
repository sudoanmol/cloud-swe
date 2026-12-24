import { Buffer } from 'node:buffer';

import { z } from 'zod';

import type { Diagnostic } from '../../harness/entries.ts';
import { formatSize, keepLines, OUTPUT_LIMITS } from '../../harness/output.ts';
import { type ToolHost, toolWorkspace } from '../../harness/tool-host.ts';
import { defineTool, type ToolOutput } from '../../harness/tools.ts';
import { toolDescriptions } from '../../prompts/index.ts';
import { MAX_FILE_BYTES } from '../../sandboxes/provider.ts';
import { brief, findFile, reasonOf } from './paths.ts';

const NUMBERED = 'Each line comes with its number and a tab before it, which are not part of the file.';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** The image type a file's first bytes say it has, whatever its name. */
function imageType(bytes: Buffer): string | undefined {
  const at = (offset: number, text: string) => bytes.toString('latin1', offset, offset + text.length) === text;

  if (bytes.subarray(0, 8).equals(PNG)) return 'image/png';
  if (bytes.length > 3 && bytes.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(0, 'BM') && bytes.length > 26 && bytes.readUInt32LE(6) === 0) return 'image/bmp';

  return undefined;
}

// The model takes still PNGs only: an animated one says so before its pixels start.
function isAnimated(bytes: Buffer): boolean {
  const mark = bytes.indexOf('acTL');

  return mark !== -1 && mark < bytes.indexOf('IDAT');
}

/** The image as it is, whatever its size: a model request carries a note for one the model would refuse. */
function readImage(path: string, type: string, bytes: Buffer): ToolOutput {
  if (type === 'image/bmp' || (type === 'image/png' && isAnimated(bytes))) {
    const message = `${path} is an image (${type}) that cannot be prepared for the model`;

    return { output: '', isError: true, diagnostics: [{ severity: 'error', code: 'unsupported_image', message }] };
  }

  return {
    output: [{ type: 'image', data: bytes.toString('base64'), mimeType: type }],
    diagnostics: [{ severity: 'info', code: 'image', message: `Read image file ${path} [${type}].` }],
  };
}

type Range = { offset?: number; limit?: number };

function readText(path: string, bytes: Buffer, { offset, limit }: Range, isNumbered: boolean): ToolOutput {
  if (bytes.includes(0)) throw new Error(`${path} is not a text file. Look at it with bash.`);
  const lines = new TextDecoder().decode(bytes).split('\n');
  // The newline at a file's end starts no line.
  const count = lines.length > 1 && lines.at(-1) === '' ? lines.length - 1 : lines.length;
  const start = Math.max(1, offset ?? 1);

  if (start > count) throw new Error(`Offset ${offset} is beyond end of file (${count} lines total)`);
  const end = Math.min(count, limit === undefined ? count : start - 1 + limit);
  const kept = keepLines(lines.slice(start - 1, end === count ? undefined : end).join('\n'), 'head');

  const numbered = () =>
    kept.text
      .replace(/\n$/, '')
      .split('\n')
      .map((line, index) => `${start + index}\t${line}`)
      .join('\n');

  const answer = (diagnostics: Diagnostic[]) => ({
    output: isNumbered ? numbered() : kept.text,
    structuredOutput: kept.text,
    diagnostics,
    // The numbers come on top of the limit.
    isWhole: isNumbered,
  });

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

export const readTool = (host: ToolHost) => {
  const isNumbered = host.env.HARNESS_TRY.includes('numbers');

  return defineTool({
    name: 'read',
    description: isNumbered ? `${toolDescriptions.read} ${NUMBERED}` : toolDescriptions.read,
    parameters: z.object({
      path: z.string().describe('Path to the file to read (relative or absolute)'),
      offset: z.int().min(0).optional().describe('Line number to start reading from (1-indexed)'),
      limit: z.int().min(1).optional().describe('Maximum number of lines to read'),
    }),
    // It changes nothing, so one that a restart cut short, or that still waited for its sandbox, runs again.
    replay: 'safe',
    async execute({ path: given, ...range }, { signal }) {
      const sandbox = await toolWorkspace(host, signal);

      const { path, absolute, info } = await findFile(sandbox, given, signal).catch((error: unknown) => {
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

      const type = imageType(bytes);

      return type ? readImage(path, type, bytes) : readText(path, bytes, range, isNumbered);
    },
  });
};
