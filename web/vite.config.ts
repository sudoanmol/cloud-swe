import { existsSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';

import babel from '@rolldown/plugin-babel';
import stylex from '@stylexjs/unplugin';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { finishBuild } from './scripts/finish-build.ts';
import { oneHighlighter } from './scripts/one-highlighter.ts';

/** The address of the settings (`APP_URL`), so that GitHub's sign-in comes back to this page. The server is behind it. */
const PORT = 8787;
const SERVER = 'http://localhost:8788';
const PAGE = new URL('dist/index.html', import.meta.url);

const isPhone = (headers: IncomingHttpHeaders) => /iPhone|Android/.test(headers['user-agent'] ?? '');

export default defineConfig({
  plugins: [
    // Each page's component is a file of its own. Its loader stays in the first one, so data and code load together.
    tanstackRouter({ target: 'react', autoCodeSplitting: true, quoteStyle: 'single', semicolons: true }),
    stylex.vite({ runtimeInjection: false, useCSSLayers: false, propertyValidationMode: 'throw' }),
    react(),
    // Fails on code the compiler can't take, which it would otherwise leave out without a word.
    babel({ presets: [reactCompilerPreset({ panicThreshold: 'all_errors' })] }),
    oneHighlighter(),
    finishBuild(),
  ],
  // Otherwise the first start in a checkout hangs, and no page opens: the libraries wait for every file to be read, and
  // StyleX finishes no file before it has the libraries.
  optimizeDeps: { holdUntilCrawlEnd: false },
  server: {
    port: PORT,
    strictPort: true,
    // `tailscale serve` shows it to a phone on the tailnet, under the machine's name there.
    allowedHosts: ['.ts.net'],
    // What the browser tests and a build write is no change to the page.
    watch: { ignored: ['**/.playwright/**', '**/dist/**'] },
    // Read before they are asked for, so that the first visit to a page doesn't wait for them either.
    warmup: { clientFiles: ['src/**/*.tsx'] },
    proxy: {
      '/v1': { target: SERVER, ws: true },
      // A phone gets the last build, from the server. What is here are hundreds of files that it can't keep, which took
      // 10 seconds over the tailnet each time it opened the app.
      '/': { target: SERVER, bypass: ({ url, headers }) => (isPhone(headers) && existsSync(PAGE) ? undefined : url) },
    },
  },
  build: {
    manifest: true,
    // The page's policy takes no `data:` font, which is what a small one would become.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { index: 'index.html', sw: 'worker/sw.ts' },
      // A browser knows a service worker by its address, so that one's name never changes.
      output: { entryFileNames: ({ name }) => (name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js') },
    },
  },
});
