import type { Attachment } from '@cloud-swe/protocol/attachments';
import { useSyncExternalStore } from 'react';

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

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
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

/** Whether the server still has them all is not known yet: `checkKept` (uploads.ts) asks. */
function keptFiles(chat: string): Attached[] {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written below.
    const kept = JSON.parse(localStorage.getItem(filesKey(chat)) ?? '[]') as (Attachment & Pick<Attached, 'sentIn'>)[];

    // Its picture comes with the answer: an image that fails to load is never asked for again.
    return kept.map((file) =>
      file.sentIn ? givenBack(file.sentIn, file) : { ...file, upload: { kind: 'busy' }, picture: undefined },
    );
  } catch {
    return [];
  }
}

export function readDraft(chat: string): Draft {
  const held = drafts.get(chat) ?? { text: localStorage.getItem(textKey(chat)) ?? '', files: keptFiles(chat) };
  drafts.set(chat, held);

  return held;
}

const saidOf = (files: readonly Attached[]) =>
  files.length === 0
    ? ''
    : JSON.stringify(files.map(({ upload: _upload, picture: _picture, ...file }) => file satisfies Attachment));

/** Writes only what is new: a file on its way changes many times a second. */
function keep(key: string, value: string, before: string | undefined) {
  if (value === before) return;

  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // The browser has no more room for this page. The draft is still there until the page closes.
  }
}

export function writeDraft(chat: string, change: Partial<Draft>) {
  const before = readDraft(chat);
  const draft = { ...before, ...change };
  drafts.set(chat, draft);
  keep(textKey(chat), draft.text, before.text);
  keep(filesKey(chat), saidOf(draft.files), saidOf(before.files));
  for (const changed of listeners) changed();
}

/**
 * Empties a draft whose message is being sent, and returns it. The browser keeps its copy until `letGo`: a page that
 * closes before the server has the message still has the draft the next time.
 */
export function takeDraft(chat: string): Draft {
  const taken = readDraft(chat);
  drafts.set(chat, EMPTY);
  for (const changed of listeners) changed();

  return taken;
}

/** Forgets what `takeDraft` left behind, as the server has the message. What was written since stays. */
export function letGo(chat: string) {
  const { text, files } = readDraft(chat);
  keep(textKey(chat), text, undefined);
  keep(filesKey(chat), saidOf(files), undefined);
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

/** Changes one file, if the draft still has it. */
export const writeFile = (chat: string, id: string, change: Partial<Attached>) =>
  writeDraft(chat, { files: readDraft(chat).files.map((file) => (file.id === id ? { ...file, ...change } : file)) });

function subscribe(changed: () => void) {
  listeners.add(changed);

  return () => listeners.delete(changed);
}

export const useDraft = (chat: string) => useSyncExternalStore(subscribe, () => readDraft(chat));
