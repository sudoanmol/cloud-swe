import { CodeView, type CodeViewItem, preloadHighlighter, registerCustomTheme } from '@pierre/diffs';

import { mark, post } from './bridge.ts';
import { DiffList, hideLibraryCounts } from './diff-list.ts';
import { languageOf } from './languages.ts';
import type { Appearance, DiffPayload, FilePayload } from './payload.ts';

mark('script');
registerCustomTheme('catppuccin-latte', () => import('@shikijs/themes/catppuccin-latte'));
registerCustomTheme('catppuccin-mocha', () => import('@shikijs/themes/catppuccin-mocha'));

const root = document.querySelector<HTMLElement>('#root');

if (root === null) throw new Error('index.html has no #root');

let list: DiffList | undefined;
const footer = document.createElement('div');
footer.className = 'list-footer';
let waitingForRender = false;

// The number of the content shown last. `rendered` carries it, so the app can tell this content's first draw from
// the last one's when the page moves to another screen.
let seq = 0;

// T3 Code's options where they fit a phone (apps/web/src/components/DiffPanel.tsx): one column, no word-level
// highlights, sticky file headers, files flush against each other. Everything else is the library's own look.
const viewer = new CodeView<undefined, undefined>({
  theme: { light: 'catppuccin-latte', dark: 'catppuccin-mocha' },
  themeType: 'light',
  diffStyle: 'unified',
  lineDiffType: 'none',
  overflow: 'scroll',
  stickyHeaders: true,
  unsafeCSS: hideLibraryCounts,
  layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
  renderHeaderPrefix: (_file, context) => list?.prefix(context.item.id),
  renderHeaderFilenameSuffix: (_file, context) => list?.suffix(context.item.id),
  renderHeaderMetadata: (_file, context) => list?.metadata(context.item.id),
  renderCodeViewFooter: () => footer,
  onPostRender: () => {
    if (!waitingForRender) return;
    waitingForRender = false;
    // Two frames: the rows are in the DOM, then painted.
    const shown = seq;
    requestAnimationFrame(() => requestAnimationFrame(() => post({ type: 'rendered', seq: shown })));
  },
});

viewer.setup(root);

mark('setup');

const themes = ['catppuccin-latte', 'catppuccin-mocha'];

// Loads the highlighter, both themes and Shiki's JavaScript engine, with a grammar when one is named, so they are
// ready by the time the app's read lands instead of loading one after another once the text arrives. A failure is an
// unhandled rejection, which the app's error script reports.
function preload(language = 'text'): void {
  void preloadHighlighter({ themes, langs: [language], preferredHighlighter: 'shiki-js' }).then(() =>
    mark(`grammar ${language}`),
  );
}

preload();

function show(items: CodeViewItem<undefined>[], shown: number, footerText = ''): void {
  seq = shown;
  footer.textContent = footerText;
  footer.hidden = footerText === '';
  waitingForRender = items.length > 0;
  viewer.setItems(items);

  if (items.length === 0) post({ type: 'rendered', seq: shown });
}

const api = {
  // A file the app is still reading, so its grammar loads during the read.
  prepare(path: string): void {
    preload(languageOf(path));
  },

  showDiff(payloadJSON: string, collapsed: string[], shown: number): void {
    mark('showDiff');
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- the app encodes it from the matching Swift type.
    const payload: DiffPayload = JSON.parse(payloadJSON);
    list = new DiffList(payload.files, new Set(collapsed));
    show(list.items(), shown, payload.footer);
  },

  setCollapsed(collapsed: string[]): void {
    for (const item of list?.collapse(new Set(collapsed)) ?? []) viewer.updateItem(item);
  },

  showFile(payloadJSON: string, shown: number): void {
    mark('showFile');
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- the app encodes it from the matching Swift type.
    const { path, text, highlight }: FilePayload = JSON.parse(payloadJSON);
    list = undefined;
    // A file's last line ends with a newline; the library would show an empty line after it.
    const contents = text.endsWith('\n') ? text.slice(0, -1) : text;
    show([{ id: path, type: 'file', file: { name: path, contents, lang: languageOf(path) } }], shown);

    if (highlight === undefined) {
      viewer.clearSelectedLines();

      return;
    }
    const range = { start: highlight[0], end: highlight[1] };
    viewer.setSelectedLines({ id: path, range });
    viewer.scrollTo({ type: 'range', id: path, range, align: 'center', behavior: 'instant' });
  },

  // Empties the page when its screen goes, so the next screen that takes it starts blank, at the top.
  clear(): void {
    list = undefined;
    waitingForRender = false;
    viewer.clearSelectedLines();
    viewer.setItems([]);
    root.scrollTop = 0;
  },

  setAppearance(appearance: Appearance): void {
    const style = document.documentElement.style;
    document.documentElement.dataset.theme = appearance.scheme;
    style.setProperty('--cv-scale', String(appearance.fontScale));
    const scale = appearance.fontScale;
    viewer.setOptions({
      ...viewer.options,
      themeType: appearance.scheme,
      overflow: appearance.wrap ? 'wrap' : 'scroll',
      // The library's row and header heights at this text size (style.css scales its font), so a scroll lands
      // before rows are measured. A header is one line plus three 8px gaps.
      itemMetrics: { lineHeight: 20 * scale, diffHeaderHeight: 20 * scale + 24 },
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
