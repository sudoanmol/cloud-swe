import { fileURLToPath } from 'node:url';

import { $ } from 'bun';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const out = source('../CloudSWE/CodeViewer/CodeViewer.bundle');

// The library reaches for every Shiki grammar and every theme it knows. The app ships only its own list.
// It also reaches for two WebAssembly highlighters it loads only when asked, and the viewer never asks.
const replacements: [RegExp, string][] = [
  [/^shiki\/langs$/, source('src/languages.ts')],
  [/^(@pierre\/theming\/themes|@pierre\/highlights\/themes\/loader)$/, source('src/no-theme-catalog.ts')],
  [/^(shiki\/wasm|shiki\/engine\/oniguruma|\.\/backends\/highlights(\.js)?)$/, source('src/unused-backend.ts')],
];

await $`rm -rf ${out} && mkdir -p ${out}`;

const { outputs } = await Bun.build({
  entrypoints: [source('src/main.ts')],
  outdir: out,
  splitting: true,
  minify: true,
  naming: { chunk: 'chunks/[name]-[hash].[ext]' },
  plugins: [
    {
      name: 'replace',
      setup(builder) {
        for (const [filter, path] of replacements) builder.onResolve({ filter }, () => ({ path }));
      },
    },
  ],
});

await $`cp ${source('src/index.html')} ${source('src/style.css')} ${out}`;

const megabytes = outputs.reduce((sum, { size }) => sum + size, 0) / 1024 / 1024;

process.stdout.write(`Built ${outputs.length} scripts, ${megabytes.toFixed(2)} MB, into ${out}\n`);
