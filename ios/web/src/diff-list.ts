import { type CodeViewItem, type FileDiffMetadata, parsePatchFiles } from '@pierre/diffs';

import { post } from './bridge.ts';
import { languageOf } from './languages.ts';
import type { DiffFile } from './payload.ts';

interface Card {
  file: DiffFile;
  // The parsed patch. A pure rename has one without lines, so its header still shows the old name.
  diff?: FileDiffMetadata;
  // Why the file shows less than all of its change, after its name.
  note?: string;
  folds: boolean;
  version: number;
}

// The library counts the lines in the patch it was given. The server's counts cover the whole file, which matters
// when the patch was cut short, so the header shows those instead, as T3 Code does for files it loads lazily.
export const hideLibraryCounts = '[data-additions-count], [data-deletions-count] { display: none; }';

// CodeView keeps an item it already has unless its version is new, so no two records ever share one.
let versions = 0;

export class DiffList {
  private readonly cards: Map<string, Card>;

  constructor(
    files: DiffFile[],
    private collapsed: Set<string>,
  ) {
    this.cards = new Map(files.map((file) => [file.path, cardOf(file)]));
  }

  items(): CodeViewItem<undefined>[] {
    return [...this.cards.values()].map((card) => this.item(card));
  }

  // The items whose collapsed state changed, with their versions bumped so CodeView renders them again.
  collapse(collapsed: Set<string>): CodeViewItem<undefined>[] {
    const changed = [...this.cards.values()].filter(
      ({ file }) => this.collapsed.has(file.path) !== collapsed.has(file.path),
    );
    this.collapsed = collapsed;

    return changed.map((card) => {
      card.version = ++versions;

      return this.item(card);
    });
  }

  // A button before the file name that collapses or expands the file. The library has no collapse control of its
  // own; T3 Code puts its toggle in the same slot.
  prefix(id: string): HTMLElement | undefined {
    if (this.cards.get(id)?.folds !== true) return undefined;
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

  suffix(id: string): HTMLElement | undefined {
    const note = this.cards.get(id)?.note;

    return note === undefined ? undefined : span('note', note);
  }

  // The server's line counts, or the binary label, where the library puts its own counts.
  metadata(id: string): HTMLElement | undefined {
    const file = this.cards.get(id)?.file;

    if (file === undefined) return undefined;
    const { added, removed } = file;

    if (file.binary || added === undefined || removed === undefined) return span('note', 'Binary file');
    const counts = span('counts');

    // The library's own rule: deletions when there are any, additions when there are any, and +0 for neither.
    if (removed > 0 || added === 0) counts.append(span('deletions', `-${removed.toLocaleString()}`));

    if (added > 0 || removed === 0) counts.append(span('additions', `+${added.toLocaleString()}`));

    return counts;
  }

  private item({ file: { path: id }, diff, folds, version }: Card): CodeViewItem<undefined> {
    if (diff !== undefined)
      return { id, type: 'diff', fileDiff: diff, version, collapsed: !folds || this.collapsed.has(id) };

    // A file with no diff to show is a collapsed empty file: CodeView draws only its header.
    return { id, type: 'file', file: { name: id, contents: '', lang: 'text' }, version, collapsed: true };
  }
}

function cardOf(file: DiffFile): Card {
  const card: Card = { file, folds: false, version: ++versions };

  if (file.binary) return card;

  if (file.patch === undefined) return { ...card, note: 'Diff not shown' };

  // A patch the library can't read gives no diff. It writes why to the web console.
  const diff = parsePatchFiles(file.patch, { cacheKeyPrefix: `${versions}:${file.path}` })
    .at(0)
    ?.files.at(0);

  if (diff === undefined) return card;
  diff.lang = languageOf(file.path);

  if (diff.hunks.length === 0) return { ...card, diff };

  return { ...card, diff, folds: true, ...(file.patchTruncated && { note: 'Cut short' }) };
}

function span(className: string, text = ''): HTMLElement {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;

  return element;
}
