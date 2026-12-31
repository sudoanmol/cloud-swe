// Fails a build that is too heavy to open fast. Counts the Brotli copies the server sends (finish-build.ts), by the
// build's own manifest: for each route, all that a first visit there loads before it shows, with the pages around it, and
// the route's own part.

import { statSync } from 'node:fs';
import { join } from 'node:path';

const KB = 1000;
const FIRST_JS = 150 * KB;
const OWN_JS = 50 * KB;
const FIRST_CSS = 20 * KB;

type Chunk = { file: string; imports?: string[]; css?: string[] };

const dist = join(import.meta.dir, '../dist');
const manifest: Record<string, Chunk> = await Bun.file(join(dist, '.vite/manifest.json')).json();

/** Chunks with all that they import before they run. */
function withImports(keys: readonly string[]): Set<Chunk> {
  const found = new Set<Chunk>();

  const add = (key: string) => {
    const chunk = manifest[key];
    if (!chunk || found.has(chunk)) return;
    found.add(chunk);
    chunk.imports?.forEach(add);
  };

  keys.forEach(add);

  return found;
}

const sizeOf = (files: Iterable<string>) =>
  [...new Set(files)].reduce((sum, file) => sum + statSync(join(dist, `${file}.br`)).size, 0);

const scripts = (chunks: Iterable<Chunk>) => [...chunks].map(({ file }) => file).filter((file) => file.endsWith('.js'));
const styles = (chunks: Iterable<Chunk>) => [...chunks].flatMap(({ css = [] }) => css);

const keys = Object.keys(manifest);
if (!manifest['index.html']) throw new Error('The manifest has no page');
const shared = withImports(['index.html']);

// The router splits a route's component off as `src/routes/<name>.tsx?tsr-split=component`.
const routes = Map.groupBy(
  keys.filter((key) => key.startsWith('src/routes/')),
  (key) => key.split('?')[0] ?? key,
);
if (routes.size === 0) throw new Error('The manifest names no route');
let isOver = false;

for (const [route, parts] of routes) {
  // `_in/_shell.tsx` is around everything in `_in/_shell/`.
  const outer = [...routes]
    .filter(([other]) => route.startsWith(other.replace(/\.tsx$/, '/')))
    .flatMap(([, keys]) => keys);
  const around = shared.union(withImports(outer));
  const own = withImports(parts).difference(around);
  const all = around.union(own);

  const sizes = [
    { what: 'JS, first load', size: sizeOf(scripts(all)), limit: FIRST_JS },
    { what: 'JS, own', size: sizeOf(scripts(own)), limit: OWN_JS },
    { what: 'CSS, first view', size: sizeOf(styles(all)), limit: FIRST_CSS },
  ];

  for (const { what, size, limit } of sizes) {
    if (size > limit) isOver = true;
    console.log(`${size > limit ? 'OVER' : 'ok  '} ${route}  ${what}: ${(size / KB).toFixed(1)} of ${limit / KB} kB`);
  }
}

if (isOver) process.exit(1);
