import type { ClientRequest } from 'node:http';

import babel from '@rolldown/plugin-babel';
import stylex from '@stylexjs/unplugin';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import { defineConfig, type ProxyOptions } from 'vite';

import { finishBuild } from './scripts/finish-build.ts';

const PORT = 5173;
const PAGE = `http://localhost:${PORT}`;
const SERVER = 'http://localhost:8787';

/** The local server takes changes only from its own address, so requests of this page get that one. */
const toServer: ProxyOptions = {
  target: SERVER,
  ws: true,
  configure(proxy) {
    const readdress = (request: ClientRequest) => {
      if (request.getHeader('Origin') === PAGE) request.setHeader('Origin', SERVER);
    };

    proxy.on('proxyReq', readdress);
    proxy.on('proxyReqWs', readdress);
  },
};

export default defineConfig({
  plugins: [
    // Each page's component is a file of its own. Its loader stays in the first one, so data and code load together.
    tanstackRouter({ target: 'react', autoCodeSplitting: true, quoteStyle: 'single', semicolons: true }),
    stylex.vite({ runtimeInjection: false, useCSSLayers: false, propertyValidationMode: 'throw' }),
    react(),
    // Fails on code the compiler can't take, which it would otherwise leave out without a word.
    babel({ presets: [reactCompilerPreset({ panicThreshold: 'all_errors' })] }),
    finishBuild(),
  ],
  server: { port: PORT, strictPort: true, proxy: { '/v1': toServer } },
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
