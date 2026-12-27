import { nearest, reindented } from './near-miss.ts';

type Edit = { oldText: string; newText: string };
type Match = { edit: number; start: number; end: number; newText: string };

const toLf = (text: string) => text.replaceAll('\r\n', '\n');

/** Text with plain quotes, dashes and spaces. Each character stays one. */
const plain = (text: string) =>
  text
    .replace(/[\u2018-\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');

// Spaces at the end of a line, and in a file also those at its very end. Each run is looked at from its start only.
const LINE_ENDS = /(?<![^\S\n])[^\S\n]+(?=\n)/g;
const FILE_ENDS = /(?<![^\S\n])[^\S\n]+(?=\n|$)/g;

const loosely = (oldText: string) => plain(oldText).replace(LINE_ENDS, '');

/** `text` without what `left` matches, and where in `text` a position of it is. */
function without(text: string, left: RegExp) {
  const gaps: { at: number; length: number }[] = [];
  let total = 0;

  const kept = text.replace(left, (gap: string, offset: number) => {
    gaps.push({ at: offset - total, length: gap.length });
    total += gap.length;

    return '';
  });

  return {
    kept,
    origin: (position: number) => gaps.reduce((sum, { at, length }) => (at < position ? sum + length : sum), position),
  };
}

/**
 * Where each edit's text is in `text`, in the file's order: as it is written, or else where only quotes, dashes, spaces or
 * line ends differ, or all of its indentation alike. Throws what the model must change when one has no one place.
 */
function locate(text: string, edits: readonly Edit[], path: string): Match[] {
  const isOne = edits.length === 1;
  const exact = without(text, /\r(?=\n)/g);
  const loose = without(plain(text), FILE_ENDS);

  const matches = edits.map((asked, edit): Match => {
    const name = isOne ? 'the text' : `edits[${edit}]`;
    const isThere = exact.kept.includes(asked.oldText) || loose.kept.includes(loosely(asked.oldText));
    const { oldText, newText } = isThere ? asked : (reindented(exact.kept, asked) ?? asked);
    const isExact = exact.kept.includes(oldText);
    const { kept, origin } = isExact ? exact : loose;
    const wanted = isExact ? oldText : loosely(oldText);
    const start = kept.indexOf(wanted);

    if (start === -1)
      throw new Error(
        `Could not find ${name} in ${path}. The oldText must match exactly including all whitespace and newlines.${nearest(exact.kept, oldText)}`,
      );

    if (kept.includes(wanted, start + 1))
      throw new Error(
        `Found ${name} more than once in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
      );

    return { edit, start: origin(start), end: origin(start + wanted.length), newText };
  });

  const ordered = matches.toSorted((a, b) => a.start - b.start);

  for (const [index, next] of ordered.entries()) {
    const previous = ordered[index - 1];

    if (previous && previous.end > next.start)
      throw new Error(
        `edits[${previous.edit}] and edits[${next.edit}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
      );
  }

  return ordered;
}

/** Whether the line at `position`, or the one before when it is the last, ends as on Windows. */
function isCrlfAt(text: string, position: number): boolean {
  const next = text.indexOf('\n', position);

  return text[(next === -1 ? text.lastIndexOf('\n') : next) - 1] === '\r';
}

/**
 * A file's text with every edit made, each found in the text as it was. Everything else stays as it is, and new lines end
 * as the ones around them do. `before` and `after` are the text for a diff. Throws what the model must change when an edit
 * can't be made.
 */
export function applyEdits(raw: string, given: readonly Edit[], path: string) {
  const mark = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = raw.slice(mark.length);
  const edits = given.map(({ oldText, newText }) => ({ oldText: toLf(oldText), newText: toLf(newText) }));
  const empty = edits.findIndex(({ oldText }) => oldText === '');

  if (empty !== -1)
    throw new Error(`${edits.length === 1 ? 'oldText' : `edits[${empty}].oldText`} must not be empty in ${path}.`);

  let content = mark;
  let from = 0;

  for (const { start, end, newText } of locate(text, edits, path)) {
    content += text.slice(from, start) + (isCrlfAt(text, start) ? newText.replaceAll('\n', '\r\n') : newText);
    from = end;
  }

  content += text.slice(from);
  const [before, after] = [toLf(text), toLf(content.slice(mark.length))];

  if (after === before)
    throw new Error(
      `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
    );

  return { before, after, content };
}
