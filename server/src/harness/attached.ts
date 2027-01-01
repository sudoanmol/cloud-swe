import { posix } from 'node:path';

import type { Attachment } from '@cloud-swe/protocol/attachments';

import { cutText } from '../lib/text.ts';
import { formatSize } from './output.ts';

// What the agent reads of the files that came with a message, and where it finds them in its sandbox.

type Named = { id: string; name: string };

// A file system takes names of 255 bytes, and a letter can have three of them.
const NAME_CHARS = 60;
const EXTENSION_CHARS = 16;

/** The name as one that a command needs no quotes for. */
function plainName(name: string): string {
  const plain = name.normalize('NFC').replaceAll(/[^\p{L}\p{M}\p{N}._-]+/gu, '-');
  const extension = cutText(posix.extname(plain), EXTENSION_CHARS);
  const stem = cutText(plain.slice(0, plain.length - posix.extname(plain).length), NAME_CHARS).replace(/^-+/, '');

  return /[^.]/.test(stem + extension) ? stem + extension : 'file';
}

/** What a message says at a glance: its text, or the names of the files that came without any. */
export const saidOrNamed = ({ text, attachments }: { text: string; attachments: readonly Named[] }): string =>
  text.trim() ? text : attachments.map(({ name }) => name).join(', ');

/** Where the file is in the sandbox, from `platformPath`'s folder on. */
export const attachedPath = ({ id, name }: Named) => posix.join('uploads', id.slice(0, 8), plainName(name));

/** One line for each file, so the agent can open what it isn't shown, and use what it is. */
export const attachedLines = (attachments: readonly Attachment[]): string =>
  attachments
    .map(
      (file) =>
        `[Attached by the user: ${JSON.stringify(file.name)} (${file.mediaType}, ${formatSize(file.bytes)}), saved at ~/.cloud-swe/${attachedPath(file)}]`,
    )
    .join('\n');
