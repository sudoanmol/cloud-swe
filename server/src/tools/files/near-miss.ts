import { cutText } from '../../lib/text.ts';

type Edit = { oldText: string; newText: string };

const indentOf = (line: string) => /^[ \t]*/.exec(line)?.[0] ?? '';

/**
 * The edit with the file's own indentation, when that is all its text gets wrong: every line of it is off by the same,
 * and it is there once. The new text is moved alike.
 */
export function reindented(text: string, { oldText, newText }: Edit): Edit | undefined {
  const lines = text.split('\n');
  const wanted = oldText.replace(/\n$/, '').split('\n');
  const first = wanted.findIndex((line) => line.trim() !== '');

  if (first === -1) return undefined;
  const isAt = (at: number) => wanted.every((line, index) => lines[at + index]?.trim() === line.trim());
  const [at, second] = lines.flatMap((_, index) => (isAt(index) ? [index] : []));

  if (at === undefined || second !== undefined) return undefined;
  const found = lines.slice(at, at + wanted.length);
  const [from, to] = [indentOf(wanted[first] ?? ''), indentOf(found[first] ?? '')];
  const isMovable = (line: string) => line.trim() === '' || line.startsWith(from);
  const moved = (line: string) => (line.trim() === '' ? line : to + line.slice(from.length));
  const replacement = newText.split('\n');

  if (![...wanted, ...replacement].every(isMovable)) return undefined;
  if (!wanted.every((line, index) => moved(line).trimEnd() === found[index]?.trimEnd())) return undefined;

  return {
    oldText: found.join('\n') + (oldText.endsWith('\n') ? '\n' : ''),
    newText: replacement.map(moved).join('\n'),
  };
}

/** Says how alike lines are to `wanted`, from 0 to 1: the share of neighbouring characters they have in common. */
function likenessTo(wanted: string): (line: string) => number {
  const pairs = (line: string) =>
    Array.from({ length: Math.max(0, line.length - 1) }, (_, at) => line.slice(at, at + 2));
  const left = new Map<string, number>();
  const add = (pair: string, count: number) => left.set(pair, (left.get(pair) ?? 0) + count).get(pair) ?? 0;
  for (const pair of pairs(wanted)) add(pair, 1);

  return (line) => {
    if (line.length > 2 * wanted.length || wanted.length > 2 * line.length) return 0;
    const found = pairs(line);
    const shared = found.filter((pair) => add(pair, -1) >= 0).length;
    // Counted down on one map, which a file of many lines would otherwise need a copy of for each.
    for (const pair of found) add(pair, 1);

    return (2 * shared) / Math.max(1, line.length + wanted.length - 2);
  };
}

const ALIKE = 0.55;
const AROUND = 2;
const MOST_LINES = 24;
const LINE_LENGTH = 240;

/** What the file has where the text of an edit was probably meant to be, with line numbers. Empty when nothing is like it. */
export function nearest(text: string, oldText: string): string {
  const lines = text.split('\n');
  const wanted = oldText.split('\n').slice(0, MOST_LINES);
  // The longest line says most about the place.
  const anchor = wanted.reduce(
    (best, line, at) => (line.trim().length > (wanted[best]?.trim().length ?? 0) ? at : best),
    0,
  );
  const likeness = likenessTo((wanted[anchor] ?? '').trim().slice(0, 500));
  let [place, best] = [-1, ALIKE];

  for (const [at, line] of lines.entries()) {
    const score = likeness(line.trim().slice(0, 500));
    if (score > best) [place, best] = [at, score];
  }

  if (place === -1) return '';
  const start = Math.max(0, place - anchor - AROUND);
  const shown = lines.slice(start, Math.min(place - anchor + wanted.length + AROUND, start + MOST_LINES));

  return `\nThe closest place in the file:\n${shown.map((line, at) => `${start + at + 1}: ${cutText(line, LINE_LENGTH)}`).join('\n')}`;
}
