import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';

import { cutText } from '../lib/text.ts';
import { attachedLines } from './attached.ts';
import type { Entry } from './entries.ts';
import { asRead, isFromPerson, type Sender } from './said.ts';
import { through } from './tool-call.ts';

// What the person wrote stays beside a summary word for word: a summary of a summary would lose or bend it a little more
// each time. It is always read from the transcript, so the tenth summary has the first message as it was written.

/** The most that these messages may take beside a summary. */
const MOST_TOKENS = 20_000;

// While they don't all fit, none may take more than the first of these parts of the room, then the next.
const LONGEST_PARTS = [1 / 2, 1 / 4, 1 / 8];

type UserEntry = Extract<Entry, { kind: 'user' }>;

/** Whether the person wrote it, or for a subagent the agent that it works for. */
const isTold = ({ from }: Sender, parent: string | null) =>
  isFromPerson({ from }) || from.kind === 'task' || (from.kind === 'message' && from.sessionId === parent);

/** A message with its number, between marks that it can't write itself, of at most about `most` characters. */
function asKept({ id, createdAt, user }: UserEntry, most: number): string {
  const text = asRead(user);
  const half = Math.floor(most / 2);
  const left = text.length - 2 * half;

  const words =
    left <= 0
      ? text
      : [
          cutText(text, half),
          `[… ${left} characters are left out here. Read them with ${through('thread_read', { entry: id, offset: half })}]`,
          cutText(text, half, text.length - half),
        ].join('\n');

  const hasPictures = user.attachments.some(({ kind }) => kind === 'image');
  const files = [attachedLines(user.attachments), ...(hasPictures ? ['[Its pictures are not shown here]'] : [])];

  return `<message entry="${id}" at="${createdAt.slice(0, 16)}Z">\n${[words, ...files]
    .filter(Boolean)
    .join('\n')
    .replaceAll(/<(?=\s*\/\s*message)/gi, '&lt;')}\n</message>`;
}

/**
 * What the person wrote in `entries`, oldest first, in at most `room` tokens; in a subagent's chat also what `parent`
 * wrote. When it doesn't all fit, long messages keep their start and end. Then the first one stays, which says what the
 * chat is for, and of the others the newest.
 */
export function keptWords(entries: readonly Entry[], parent: string | null, room: number): string | undefined {
  const most = Math.min(MOST_TOKENS, room);
  const told = entries.filter((entry) => entry.kind === 'user').filter(({ user }) => isTold(user, parent));
  let texts: string[] = [];

  for (const part of [Infinity, ...LONGEST_PARTS]) {
    // About four characters are a token.
    texts = told.map((entry) => asKept(entry, Math.floor(most * part * 4)));
    if (estimateTextTokens(texts.join('\n\n')) <= most) return texts.join('\n\n') || undefined;
  }

  const [first = '', ...others] = texts;
  // Some of it is for the line about those that are left out.
  let left = most - estimateTextTokens(first) - 100;

  if (left < 0) return undefined;
  const gap = others.findLastIndex((text) => (left -= estimateTextTokens(text) + 1) < 0);
  const newestLeftOut = told[gap + 1];

  const leftOut = newestLeftOut
    ? [
        `[${gap + 1} more, sent after that one, are left out here. Look back from the newest of them with ${through('thread_read', { before: newestLeftOut.id + 1 })}]`,
      ]
    : [];

  return [first, ...leftOut, ...others.slice(gap + 1)].join('\n\n');
}
