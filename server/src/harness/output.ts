import { Buffer } from 'node:buffer';

import type { ImageContent, TextContent } from '@earendil-works/pi-ai';

import type { Diagnostic } from './entries.ts';

/** What the model gets of one tool's output at most. */
export const OUTPUT_LIMITS = { lines: 2000, bytes: 50 * 1024 };

/** A size as messages to the model say it. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;

  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Text as lines, where a newline at the end starts no other. */
function linesOf(text: string): string[] {
  const lines = text.split('\n');

  if (lines.at(-1) === '') lines.pop();

  return lines;
}

export type Kept = {
  text: string;
  /** Whole lines kept: none when one line alone is too long, and the text is then a piece of it. */
  lines: number;
  /** What was hit first, or undefined when everything was kept. */
  limit: 'lines' | 'bytes' | undefined;
};

/** At most `limit` bytes of `line` from its start or its end, never half a character. */
function piece(line: string, end: 'head' | 'tail', limit: number): string {
  const bytes = Buffer.from(line);
  const isInside = (index: number) => ((bytes[index] ?? 0) & 0xc0) === 0x80;
  let cut = end === 'head' ? limit : bytes.length - limit;
  while (isInside(cut)) cut += end === 'head' ? -1 : 1;

  return (end === 'head' ? bytes.subarray(0, cut) : bytes.subarray(cut)).toString();
}

/** The whole lines of `text` that fit the limits, from its start or its end. */
export function keepLines(
  text: string,
  end: 'head' | 'tail',
  { lines: maxLines, bytes: maxBytes } = OUTPUT_LIMITS,
): Kept {
  const lines = linesOf(text);

  if (lines.length <= maxLines && Buffer.byteLength(text) <= maxBytes)
    return { text, lines: lines.length, limit: undefined };

  const ordered = end === 'head' ? lines : lines.reverse();
  const kept: string[] = [];
  let bytes = 0;

  for (const line of ordered) {
    if (kept.length === maxLines) break;
    bytes += Buffer.byteLength(line) + (kept.length > 0 ? 1 : 0);
    if (bytes > maxBytes) break;
    kept.push(line);
  }

  if (kept.length === 0) return { text: piece(ordered[0] ?? '', end, maxBytes), lines: 0, limit: 'bytes' };

  return {
    text: (end === 'head' ? kept : kept.reverse()).join('\n'),
    lines: kept.length,
    limit: kept.length === maxLines ? 'lines' : 'bytes',
  };
}

// What a command's output is cut to: most say what they do first and how it went last.
const HEAD_LIMITS = { lines: 80, bytes: 5734 };
const TAIL_LIMITS = { lines: 120, bytes: 8602 };

export const isLong = (all: { lines: number; bytes: number }) =>
  all.lines > HEAD_LIMITS.lines + TAIL_LIMITS.lines || all.bytes > HEAD_LIMITS.bytes + TAIL_LIMITS.bytes;

/** The first and the last lines of a long output, given a piece of it from each end. */
export function keepEnds(start: string, end: string, all: { lines: number; bytes: number }): string {
  const [head, tail] = [keepLines(start, 'head', HEAD_LIMITS).text, keepLines(end, 'tail', TAIL_LIMITS).text];
  const size = formatSize(all.bytes - Buffer.byteLength(head) - Buffer.byteLength(tail));
  // Both ends can be pieces of one line.
  const lines = Math.max(0, all.lines - linesOf(head).length - linesOf(tail).length);

  return `${head}\n[… ${lines} lines, ${size}, left out …]\n${tail}`;
}

/** What the model is told when only the beginning or the end of an output is left. */
export const truncated = (
  left: 'beginning' | 'end',
  all: { lines: number; bytes: number },
  kept: string,
): Diagnostic => ({
  severity: 'warn',
  code: 'truncated',
  message: `Output truncated to its ${left}: ${all.lines - linesOf(kept).length} lines, ${all.bytes - Buffer.byteLength(kept)} bytes dropped`,
});

type Content = (TextContent | ImageContent)[];

/** A tool's output within the limits, and what the model is told of the rest. The head stays. */
export function boundOutput(content: Content): { content: Content; diagnostics: Diagnostic[] } {
  const text = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
  const kept = keepLines(text, 'head');

  if (!kept.limit) return { content, diagnostics: [] };
  const all = { lines: linesOf(text).length, bytes: Buffer.byteLength(text) };

  return {
    content: [{ type: 'text', text: kept.text }, ...content.filter((block) => block.type === 'image')],
    diagnostics: [truncated('beginning', all, kept.text)],
  };
}
