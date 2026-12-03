/**
 * Path: ios/web/src/diff-list.ts
 * Used by: ios/web/src/main module
 * Purpose: Turns the changed files the app sends into CodeView items, one card per file, and draws each card's header.
 */

import { type CodeViewItem, type FileDiffMetadata, parsePatchFiles } from '@pierre/diffs';

import { post } from './bridge.ts';
import type { DiffFile, DiffPayload } from './payload.ts';

// What a card can show under its header. `none` is a file with nothing to expand, such as a pure rename.
type Body = { kind: 'diff'; diff: FileDiffMetadata } | { kind: 'note'; text: string } | { kind: 'none' };

interface Card {
  file: DiffFile;
  body: Body;
  version: number;
}

export class DiffList {
  private cards = new Map<string, Card>();
  private collapsed = new Set<string>();

  constructor(private readonly payload: DiffPayload) {
    for (const file of payload.files) this.cards.set(file.path, { file, body: bodyOf(file, payload), version: 0 });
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
      card.version += 1;
      changed.push(this.item(card));
    }

    return changed;
  }

  header(id: string): HTMLElement | undefined {
    const card = this.cards.get(id);

    if (card === undefined) return undefined;

    return headerElement(card, this.isCollapsed(card), this.payload);
  }

  private isCollapsed(card: Card): boolean {
    return card.body.kind !== 'diff' || this.collapsed.has(card.file.path);
  }

  private item(card: Card): CodeViewItem<undefined> {
    const id = card.file.path;

    if (card.body.kind === 'diff')
      return { id, type: 'diff', fileDiff: card.body.diff, version: card.version, collapsed: this.isCollapsed(card) };

    // A card with no code is a collapsed empty file: CodeView draws only its header.
    return { id, type: 'file', file: { name: id, contents: '', lang: 'text' }, version: card.version, collapsed: true };
  }
}

function bodyOf(file: DiffFile, payload: DiffPayload): Body {
  if (file.binary) return { kind: 'none' };

  if (file.patch === null) return { kind: 'note', text: payload.notShown };

  try {
    const diff = parsePatchFiles(file.patch, { cacheKeyPrefix: file.path }).at(0)?.files.at(0);

    if (diff === undefined || diff.hunks.length === 0) return { kind: 'none' };
    diff.lang = file.language ?? 'text';

    return { kind: 'diff', diff };
  } catch (error) {
    post({ type: 'error', message: `Patch for ${file.path} did not parse: ${String(error)}` });

    return { kind: 'none' };
  }
}

function headerElement(card: Card, collapsed: boolean, payload: DiffPayload): HTMLElement {
  const { file, body } = card;
  const expandable = body.kind === 'diff';
  const header = document.createElement('div');
  header.className = 'card-header';
  header.slot = 'header-custom';

  const row = document.createElement(expandable ? 'button' : 'div');
  row.className = 'card-row';

  if (expandable) {
    row.setAttribute('aria-expanded', String(!collapsed));
    row.addEventListener('click', () => post({ type: 'toggle', path: file.path }));
  }

  row.append(chevron(body.kind !== 'none', collapsed && expandable), title(file), trailing(file, payload));
  header.append(row);

  const note = noteOf(card, collapsed, payload);

  if (note !== null) {
    const element = document.createElement('div');
    element.className = 'card-note';
    element.textContent = note;
    header.append(element);
  }

  return header;
}

function noteOf({ file, body }: Card, collapsed: boolean, payload: DiffPayload): string | null {
  if (body.kind === 'note') return body.text;

  return body.kind === 'diff' && file.patchTruncated && !collapsed ? payload.cutShort : null;
}

function chevron(shown: boolean, collapsed: boolean): HTMLElement {
  const element = document.createElement('span');
  element.className = 'chevron';
  element.setAttribute('aria-hidden', 'true');

  if (!shown) return element;
  element.dataset.collapsed = String(collapsed);
  element.innerHTML =
    '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  return element;
}

function title(file: DiffFile): HTMLElement {
  const element = document.createElement('span');
  element.className = 'path';

  if (file.oldPath !== null) {
    element.append(dimmed(`${file.oldPath} → `));
  }

  const slash = file.path.lastIndexOf('/') + 1;

  if (slash > 0) element.append(dimmed(file.path.slice(0, slash)));
  element.append(file.path.slice(slash));

  return element;
}

function dimmed(text: string): HTMLElement {
  const element = document.createElement('span');
  element.className = 'dim';
  element.textContent = text;

  return element;
}

function trailing(file: DiffFile, payload: DiffPayload): HTMLElement {
  const element = document.createElement('span');
  element.className = 'counts';

  if (file.binary || file.added === null || file.removed === null) {
    element.classList.add('label');
    element.textContent = payload.binary;

    return element;
  }

  const added = document.createElement('span');
  added.className = 'added';
  added.textContent = `+${file.added.toLocaleString()}`;
  const removed = document.createElement('span');
  removed.className = 'removed';
  removed.textContent = `−${file.removed.toLocaleString()}`;
  element.append(added, ' ', removed);

  return element;
}
