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
};

/** A message that isn't sent yet. It outlives the page: its text here, its files on the server. */
export type Draft = { text: string; files: readonly Attached[] };

/** The draft of a chat that doesn't exist yet. */
export const NEW = 'new';

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const textKey = (chat: string) => `draft:${chat}`;
const filesKey = (chat: string) => `draft-files:${chat}`;

export const pictureOf = ({ id, kind }: Attachment) =>
  kind === 'image' ? `/v1/attachments/${encodeURIComponent(id)}/image` : undefined;

/** Whether the server still has them all is not known yet: `checkKept` (uploads.ts) asks. */
function keptFiles(chat: string): Attached[] {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written below.
    const kept = JSON.parse(localStorage.getItem(filesKey(chat)) ?? '[]') as Attachment[];

    // Its picture comes with the answer: an image that fails to load is never asked for again.
    return kept.map((file) => ({ ...file, upload: { kind: 'busy' }, picture: undefined }));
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
function keep(key: string, value: string, before: string) {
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

/** Changes one file, if the draft still has it. */
export const writeFile = (chat: string, id: string, change: Partial<Attached>) =>
  writeDraft(chat, { files: readDraft(chat).files.map((file) => (file.id === id ? { ...file, ...change } : file)) });

function subscribe(changed: () => void) {
  listeners.add(changed);

  return () => listeners.delete(changed);
}

export const useDraft = (chat: string) => useSyncExternalStore(subscribe, () => readDraft(chat));
