/**
 * Path: ios/web/build.ts
 * Used by: none; run by `bun run build` in ios/web.
 * Purpose: Bundles the code viewer page into ios/CloudSWE/CodeViewer/CodeViewer.bundle, which the app ships as is.
 */

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { build, type Plugin } from 'esbuild';

import { bundledLanguages } from './src/languages.ts';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const out = source('../CloudSWE/CodeViewer/CodeViewer.bundle/');

// The library reaches for every Shiki grammar and every theme it knows. The app ships only its own list.
// It also reaches for two WebAssembly highlighters it loads only when asked, and the viewer never asks.
const replacements: [RegExp, string][] = [
  [/^shiki\/langs$/, source('src/languages.ts')],
  [/^(@pierre\/theming\/themes|@pierre\/highlights\/themes\/loader)$/, source('src/no-theme-catalog.ts')],
  [/^(shiki\/wasm|shiki\/engine\/oniguruma|\.\/backends\/highlights(\.js)?)$/, source('src/unused-backend.ts')],
];

const replace: Plugin = {
  name: 'replace',
  setup(builder) {
    for (const [filter, path] of replacements) builder.onResolve({ filter }, () => ({ path }));
  },
};

rmSync(out, { recursive: true, force: true });

mkdirSync(out, { recursive: true });

const result = await build({
  entryPoints: [source('src/main.ts')],
  bundle: true,
  splitting: true,
  format: 'esm',
  target: 'safari26',
  minify: true,
  legalComments: 'none',
  outdir: out,
  chunkNames: 'chunks/[name]-[hash]',
  metafile: true,
  plugins: [replace],
});

copyFileSync(source('src/index.html'), `${out}index.html`);

copyFileSync(source('src/style.css'), `${out}style.css`);

// The Swift tests read this to check that every language the app picks is bundled.
writeFileSync(`${out}languages.json`, `${JSON.stringify(Object.keys(bundledLanguages).sort())}\n`);

const bytes = Object.values(result.metafile.outputs).reduce((sum, output) => sum + output.bytes, 0);
const files = Object.keys(result.metafile.outputs).length;

process.stdout.write(`Built ${files} scripts, ${(bytes / 1024 / 1024).toFixed(2)} MB, into ${out}\n`);
