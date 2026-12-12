/**
 * Path: ios/web/src/diff-list.ts
 * Used by: ios/web/src/main module
 * Purpose: Turns the changed files the app sends into CodeView items, one per file, and fills the slots of the library's own file header.
 */

import { type CodeViewItem, type FileDiffMetadata, parsePatchFiles } from '@pierre/diffs';

import { post } from './bridge.ts';
import type { DiffFile, DiffPayload } from './payload.ts';

// What a file shows under its header. `none` has nothing to expand, such as a pure rename; it keeps the parsed diff
// when there is one, so the header still shows the old name.
type Body =
  | { kind: 'diff'; diff: FileDiffMetadata }
  | { kind: 'note'; text: string }
  | { kind: 'none'; diff: FileDiffMetadata | null };

interface Card {
  file: DiffFile;
  body: Body;
  version: number;
}

// The library counts the lines in the patch it was given. The server's counts cover the whole file, which matters
// when the patch was cut short, so the header shows those instead, as T3 Code does for files it loads lazily.
export const hideLibraryCounts = '[data-additions-count], [data-deletions-count] { display: none; }';

// CodeView keeps an item it already has unless its version is new, so no two records ever share one.
let versions = 0;

export class DiffList {
  private cards = new Map<string, Card>();
  private collapsed = new Set<string>();

  constructor(private readonly payload: DiffPayload) {
    for (const file of payload.files)
      this.cards.set(file.path, { file, body: bodyOf(file, payload), version: ++versions });
  }

  items(collapsed: Set<string>): CodeViewItem<undefined>[] {
    this.collapsed = collapsed;

    return [...this.cards.values()].map((card) => this.item(card));
  }

  // The items whose collapsed state changed, with their versions bumped so CodeView renders them again.
  changed(collapsed: Set<string>): CodeViewItem<undefined>[] {
    const before = this.collapsed;
    this.collapsed = collapsed;
    const changed: CodeViewItem<undefined>[] = [];

    for (const card of this.cards.values()) {
      if (before.has(card.file.path) === collapsed.has(card.file.path)) continue;
      card.version = ++versions;
      changed.push(this.item(card));
    }

    return changed;
  }

  // A button before the file name that collapses or expands the file. The library has no collapse control of its
  // own; T3 Code puts its toggle in the same slot.
  prefix(id: string): HTMLElement | undefined {
    const card = this.cards.get(id);

    if (card?.body.kind !== 'diff') return undefined;
    const collapsed = this.collapsed.has(id);
    const button = document.createElement('button');
    button.className = 'collapse-toggle';
    button.setAttribute('aria-expanded', String(!collapsed));
    button.setAttribute('aria-label', id);
    button.dataset.collapsed = String(collapsed);
    button.innerHTML =
      '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    button.addEventListener('click', () => post({ type: 'toggle', path: id }));

    return button;
  }

  // A short note after the file name when the file shows less than all of its change.
  suffix(id: string): HTMLElement | undefined {
    const card = this.cards.get(id);
    const note = card === undefined ? null : noteOf(card, this.payload);

    if (note === null) return undefined;

    return span('note', note);
  }

  // The server's line counts, or the binary label, where the library puts its own counts.
  metadata(id: string): HTMLElement | undefined {
    const file = this.cards.get(id)?.file;

    if (file === undefined) return undefined;

    if (file.binary || file.added === null || file.removed === null) return span('note', this.payload.binary);
    const counts = document.createElement('span');
    counts.className = 'counts';

    // The library's own rule: deletions when there are any, additions when there are any, and +0 for neither.
    if (file.removed > 0 || file.added === 0) counts.append(span('deletions', `-${file.removed.toLocaleString()}`));

    if (file.added > 0 || file.removed === 0) counts.append(span('additions', `+${file.added.toLocaleString()}`));

    return counts;
  }

  private item(card: Card): CodeViewItem<undefined> {
    const id = card.file.path;
    const { body, version } = card;

    if (body.kind === 'diff')
      return { id, type: 'diff', fileDiff: body.diff, version, collapsed: this.collapsed.has(id) };

    if (body.kind === 'none' && body.diff !== null)
      return { id, type: 'diff', fileDiff: body.diff, version, collapsed: true };

    // A file with no diff to show is a collapsed empty file: CodeView draws only its header.
    return { id, type: 'file', file: { name: id, contents: '', lang: 'text' }, version, collapsed: true };
  }
}

function bodyOf(file: DiffFile, payload: DiffPayload): Body {
  if (file.binary) return { kind: 'none', diff: null };

  if (file.patch === null) return { kind: 'note', text: payload.notShown };

  try {
    const diff = parsePatchFiles(file.patch, { cacheKeyPrefix: `${++versions}:${file.path}` })
      .at(0)
      ?.files.at(0);

    if (diff === undefined) return { kind: 'none', diff: null };
    diff.lang = file.language ?? 'text';

    return diff.hunks.length === 0 ? { kind: 'none', diff } : { kind: 'diff', diff };
  } catch (error) {
    post({ type: 'error', message: `Patch for ${file.path} did not parse: ${String(error)}` });

    return { kind: 'none', diff: null };
  }
}

function noteOf({ file, body }: Card, payload: DiffPayload): string | null {
  if (body.kind === 'note') return body.text;

  return body.kind === 'diff' && file.patchTruncated ? payload.cutShort : null;
}

function span(className: string, text: string): HTMLElement {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;

  return element;
}
