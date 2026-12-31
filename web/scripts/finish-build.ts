import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

import type { Plugin } from 'vite';

/** Whatever isn't compressed already. */
const PACKED = /\.(?:js|css|html|svg|webmanifest)$/;

const filesIn = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    // What the build leaves for scripts/budget.ts.
    .filter((name) => !name.startsWith('.vite/'))
    .toSorted();

/** Writes the build's files and version into its service worker, then a Brotli copy beside each file that shrinks. */
export function finishBuild(): Plugin {
  let folder = '';

  return {
    name: 'finish-build',
    apply: 'build',
    configResolved(config) {
      folder = resolve(config.root, config.build.outDir);
    },
    // Not `closeBundle`, which also runs after a build that failed, and would hide why.
    writeBundle: {
      order: 'post',
      sequential: true,
      handler() {
        const read = (name: string) => readFileSync(join(folder, name));
        const names = filesIn(folder);
        const kept = names.filter((name) => !['sw.js', 'index.html'].includes(name));
        const version = createHash('sha256');
        for (const name of names) version.update(name).update(read(name));

        const worker = read('sw.js').toString();
        if (!worker.includes('__FILES__')) throw new Error('worker/sw.ts has lost the name that the build fills in');
        const files = JSON.stringify(kept.map((name) => `/${name}`));
        // The version is there for the browser, which takes a worker for new when a byte of it differs.
        writeFileSync(join(folder, 'sw.js'), `${worker.replaceAll('__FILES__', files)}\n// ${version.digest('hex')}\n`);

        // Node's default quality is the highest.
        for (const name of names.filter((name) => PACKED.test(name)))
          writeFileSync(join(folder, `${name}.br`), brotliCompressSync(read(name)));
      },
    },
  };
}
