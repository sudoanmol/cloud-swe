// The folders of server/src, lowest first: each imports only from the ones before it. Code never imports from outside
// its own package's src/, tests and scripts included. Files directly in server/src wire the folders together: a folder
// may take only its settings, the type of the shared services and tracing from them.

import { posix } from 'node:path';

const FOLDERS = [
  'lib',
  'db',
  'account',
  'sandboxes',
  'harness',
  'environments',
  'commands',
  'guidance',
  'git',
  'files',
  'attachments',
  'prompts',
  'mcp',
  'tools',
  'sessions',
];
// Loose files any folder may import from.
const SHARED = ['env.ts', 'services.ts', 'telemetry.ts'];
const IMPORT = /^(?:import|export)\s[^;]*?from\s+'(\.[^']+)'/gm;

const problems = [];

for (const src of ['server/src', 'protocol/src']) {
  for await (const file of new Bun.Glob(`${src}/**/*.ts`).scan()) {
    const [folder, ...inside] = posix.relative(src, file).split('/');
    // A file directly in src/ may import from every folder.
    const reach = inside.length > 0 ? FOLDERS.indexOf(folder) : FOLDERS.length;

    if (reach < 0) problems.push(`${src}/${folder} is not in the list`);

    for (const [, path] of (await Bun.file(file).text()).matchAll(IMPORT)) {
      const target = posix.join(posix.dirname(file), path);
      const [from] = posix.relative(src, target).split('/');
      const isOpen = from === folder || SHARED.includes(from);

      if (from === '..' || (!isOpen && inside.length > 0 && !FOLDERS.slice(0, reach).includes(from)))
        problems.push(`${file} imports ${target}`);
    }
  }
}

if (problems.length > 0) {
  console.error(
    `${problems.sort().join('\n')}\nImports run one way (scripts/check-folders.mjs): ${FOLDERS.join(' → ')}`,
  );
  process.exit(1);
}
