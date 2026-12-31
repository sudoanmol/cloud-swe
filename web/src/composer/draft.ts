import { useSyncExternalStore } from 'react';

import type { Picture } from './pictures.ts';

/** A message that isn't sent yet. Its text outlives the page, its images don't. */
export type Draft = { text: string; pictures: readonly Picture[] };

/** The draft of a chat that doesn't exist yet. */
export const NEW = 'new';

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const keyOf = (chat: string) => `draft:${chat}`;

export function readDraft(chat: string): Draft {
  const held = drafts.get(chat) ?? { text: localStorage.getItem(keyOf(chat)) ?? '', pictures: [] };
  drafts.set(chat, held);

  return held;
}

export function writeDraft(chat: string, draft: Draft) {
  drafts.set(chat, draft);
  if (draft.text) localStorage.setItem(keyOf(chat), draft.text);
  else localStorage.removeItem(keyOf(chat));
  for (const changed of listeners) changed();
}

function subscribe(changed: () => void) {
  listeners.add(changed);

  return () => listeners.delete(changed);
}

export const useDraft = (chat: string) => useSyncExternalStore(subscribe, () => readDraft(chat));
