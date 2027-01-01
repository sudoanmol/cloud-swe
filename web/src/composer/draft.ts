import type { Attachment } from '@cloud-swe/protocol/attachments';
import { useSyncExternalStore } from 'react';

import { keep } from '../data/kept.ts';
import { listeners } from '../data/listeners.ts';
import { parsed } from '../data/parsed.ts';

type Upload =
  /** On its way, or about to be. `percent` is missing while nothing moves. */
  { kind: 'busy'; percent?: number } | { kind: 'ready' } | { kind: 'failed'; message: string; canRetry: boolean };

/** A file in a draft. Until it is ready, its type and kind are this browser's guess. */
export type Attached = Attachment & {
  upload: Upload;
  /** An address that shows it, for an image. */
  picture: string | undefined;
  /** The chat that has it already, when a message that held it was taken back. It is ready, and stays with the chat. */
  sentIn?: string;
};

/** A message that isn't sent yet. It outlives the page: its text here, its files on the server. */
export type Draft = { text: string; files: readonly Attached[] };

/** The draft of a chat that doesn't exist yet. */
export const NEW = 'new';
export const EMPTY: Draft = { text: '', files: [] };
export const isBlank = ({ text, files }: Draft) => text.trim() === '' && files.length === 0;

const drafts = new Map<string, Draft>();
const { tell, subscribe } = listeners();
const textKey = (chat: string) => `draft:${chat}`;
const filesKey = (chat: string) => `draft-files:${chat}`;

export const pictureOf = ({ id, kind }: Attachment) =>
  kind === 'image' ? `/v1/attachments/${encodeURIComponent(id)}/image` : undefined;

/** An address that shows a file that was sent in a chat, for an image. */
export const sentPictureOf = (chat: string, { id, kind }: Attachment) =>
  kind === 'image' ? `/v1/sessions/${chat}/attachments/${encodeURIComponent(id)}` : undefined;

/** A file that a chat gives back with the message it was in. */
export const givenBack = (chat: string, file: Attachment): Attached => ({
  ...file,
  sentIn: chat,
  upload: { kind: 'ready' },
  picture: sentPictureOf(chat, file),
});

/** What is written down of a file: what this page alone knows of it comes back with `ready` or `keptFiles`. */
export type KeptFile = Attachment & Pick<Attached, 'sentIn'>;

export const toKeep = (files: readonly Attached[]) =>
  files.map(({ upload: _upload, picture: _picture, ...file }): KeptFile => file);

/** A file that the server has. */
export const ready = (file: KeptFile): Attached =>
  file.sentIn ? givenBack(file.sentIn, file) : { ...file, upload: { kind: 'ready' }, picture: pictureOf(file) };

/** Whether the server still has them all is not known yet: `checkKept` (uploads.ts) asks. */
const keptFiles = (chat: string) =>
  (parsed<KeptFile[]>(localStorage.getItem(filesKey(chat)) ?? '[]') ?? []).map(
    // Its picture comes with the answer: an image that fails to load is never asked for again.
    (file): Attached => (file.sentIn ? ready(file) : { ...file, upload: { kind: 'busy' }, picture: undefined }),
  );

export function readDraft(chat: string): Draft {
  const held = drafts.get(chat) ?? { text: localStorage.getItem(textKey(chat)) ?? '', files: keptFiles(chat) };
  drafts.set(chat, held);

  return held;
}

const saidOf = (files: readonly Attached[]) => (files.length === 0 ? '' : JSON.stringify(toKeep(files)));

export function writeDraft(chat: string, change: Partial<Draft>) {
  const before = readDraft(chat);
  const draft = { ...before, ...change };
  drafts.set(chat, draft);
  // Only what is new: a file on its way changes many times a second.
  if (draft.text !== before.text) keep(textKey(chat), draft.text);
  const files = saidOf(draft.files);
  if (files !== saidOf(before.files)) keep(filesKey(chat), files);
  tell();
}

/** Puts a message back in front of what was written since. */
export function giveBack(chat: string, { text, files }: Draft) {
  const held = readDraft(chat);
  const known = new Set(files.map(({ id }) => id));
  writeDraft(chat, {
    text: [text, held.text].filter((part) => part.trim() !== '').join('\n\n'),
    files: [...files, ...held.files.filter(({ id }) => !known.has(id))],
  });
}

/** A file by its ID, in whichever draft has it by now: it goes along when a new chat starts. */
export const fileOf = (id: string) => [...drafts.values()].flatMap(({ files }) => files).find((file) => file.id === id);

/** Changes one file, if a draft still has it. */
export function writeFile(id: string, change: Partial<Attached>) {
  for (const [chat, { files }] of drafts)
    if (files.some((file) => file.id === id))
      writeDraft(chat, { files: files.map((file) => (file.id === id ? { ...file, ...change } : file)) });
}

export const useDraft = (chat: string) => useSyncExternalStore(subscribe, () => readDraft(chat));
