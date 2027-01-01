import type { Plugin } from 'vite';

const NOTHING = '\0nothing';
const THEMES = '\0themes';

/** What `@pierre/diffs` can load besides, which `src/chat/patch.tsx` never asks it for. */
const UNUSED = ['./backends/shiki.js', 'shiki/core', 'shiki/langs', '@pierre/theming/themes'];

/**
 * Keeps the diffs' second highlighter out of the build, with its languages and themes: some 900 files, which the service
 * worker would fetch on a first visit.
 */
export const oneHighlighter = (): Plugin => ({
  name: 'one-highlighter',
  apply: 'build',
  enforce: 'pre',
  resolveId(id, importer) {
    if (!importer?.includes('/@pierre/diffs/')) return undefined;
    if (id === '@pierre/highlights/themes/loader') return THEMES;

    return UNUSED.includes(id) ? NOTHING : undefined;
  },
  load(id) {
    if (id === NOTHING) return 'export {};';
    if (id !== THEMES) return undefined;

    return `export const themes = {
      'pierre-light': () => import('@pierre/highlights/themes/pierre-light'),
      'pierre-dark': () => import('@pierre/highlights/themes/pierre-dark'),
    };`;
  },
});
