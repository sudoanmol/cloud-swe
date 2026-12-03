/**
 * Path: ios/web/src/main.ts
 * Used by: none; the page's entry, loaded by ios/web/src/index.html.
 * Purpose: One CodeView in one scroll area showing a list of diffs or one file, driven by the app through `window.codeViewer`.
 */

import { CodeView, type CodeViewItem, registerCustomTheme } from '@pierre/diffs';

import { post } from './bridge.ts';
import { DiffList } from './diff-list.ts';
import { fileItem, FILE_ID } from './file-view.ts';
import type { Appearance, DiffPayload, FilePayload } from './payload.ts';
import { shadowCSS } from './shadow-css.ts';

registerCustomTheme('catppuccin-latte', () => import('@shikijs/themes/catppuccin-latte'));

registerCustomTheme('catppuccin-mocha', () => import('@shikijs/themes/catppuccin-mocha'));

const root = document.querySelector<HTMLElement>('#root');

if (root === null) throw new Error('index.html has no #root');

let list: DiffList | undefined;
let footer: HTMLElement | undefined;
let waitingForRender = false;

const viewer = new CodeView<undefined, undefined>({
  theme: { light: 'catppuccin-latte', dark: 'catppuccin-mocha' },
  themeType: 'light',
  diffStyle: 'unified',
  diffIndicators: 'classic',
  hunkSeparators: 'metadata',
  lineDiffType: 'none',
  overflow: 'scroll',
  unsafeCSS: shadowCSS,
  layout: { paddingTop: 0, paddingBottom: 0, gap: 10 },
  renderCustomHeader: (_file, context) => list?.header(context.item.id),
  renderCodeViewFooter: () => footer,
  onPostRender: () => {
    if (!waitingForRender) return;
    waitingForRender = false;
    // Two frames: the rows are in the DOM, then painted.
    requestAnimationFrame(() => requestAnimationFrame(() => post({ type: 'rendered' })));
  },
});

viewer.setup(root);

function show(items: CodeViewItem<undefined>[], footerText: string | null): void {
  footer ??= document.createElement('div');
  footer.className = 'list-footer';
  footer.textContent = footerText ?? '';
  footer.hidden = footerText === null;
  waitingForRender = items.length > 0;
  viewer.setItems(items);

  if (items.length === 0) post({ type: 'rendered' });
}

function collapsedSet(json: string): Set<string> {
  const paths: string[] = JSON.parse(json);

  return new Set(paths);
}

const api = {
  showDiff(payloadJSON: string, collapsedJSON: string): void {
    const payload: DiffPayload = JSON.parse(payloadJSON);
    document.documentElement.dataset.mode = 'diff';
    list = new DiffList(payload);
    show(list.items(collapsedSet(collapsedJSON)), payload.footer);
  },

  setCollapsed(collapsedJSON: string): void {
    for (const item of list?.changed(collapsedSet(collapsedJSON)) ?? []) viewer.updateItem(item);
  },

  showFile(payloadJSON: string): void {
    const payload: FilePayload = JSON.parse(payloadJSON);
    document.documentElement.dataset.mode = 'file';
    list = undefined;
    show([fileItem(payload)], payload.footer);

    if (payload.highlight === null) {
      viewer.clearSelectedLines();

      return;
    }

    viewer.setSelectedLines({ id: FILE_ID, range: payload.highlight });
    viewer.scrollTo({ type: 'range', id: FILE_ID, range: payload.highlight, align: 'center', behavior: 'instant' });
  },

  setAppearance(appearanceJSON: string): void {
    const appearance: Appearance = JSON.parse(appearanceJSON);
    const style = document.documentElement.style;
    document.documentElement.dataset.theme = appearance.scheme;
    style.setProperty('--cv-scale', String(appearance.fontScale));
    const scale = appearance.fontScale;
    viewer.setOptions({
      ...viewer.options,
      themeType: appearance.scheme,
      overflow: appearance.wrap ? 'wrap' : 'scroll',
      // The sizes in style.css and shadow-css.ts at this text size, so a scroll lands before rows are measured.
      itemMetrics: { lineHeight: 20 * scale, diffHeaderHeight: 44 * scale, hunkSeparatorHeight: 24 * scale },
    });
  },
};

declare global {
  interface Window {
    codeViewer: typeof api;
  }
}

window.codeViewer = api;

document.addEventListener('securitypolicyviolation', (event) => {
  post({ type: 'error', message: `Blocked ${event.blockedURI} by ${event.violatedDirective}` });
});

// A click on a link inside the code never leaves the page.
document.addEventListener('click', (event) => {
  if (event.composedPath().some((target) => target instanceof HTMLAnchorElement)) event.preventDefault();
});

post({ type: 'loaded' });
