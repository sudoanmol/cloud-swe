/**
 * Path: scripts/verify-drift.mjs
 * Used by: package.json (bun run verify), .github/workflows/ci.yml.
 * Purpose: Checks that every file named in a TLA+ model's "Code it stands for:" list exists, and when given a base ref fails if a modelled source file changed without its spec changing too.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const specs = readdirSync('specs')
  .filter((name) => name.endsWith('.tla'))
  .toSorted();

const parseModelledFiles = (specPath) => {
  const lines = readFileSync(specPath, 'utf8').split('\n');
  const start = lines.findIndex((line) => /^\s*Code it stands for:\s*$/.test(line));

  if (start === -1) return [];

  const files = [];

  for (let i = start + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();

    if (!trimmed || trimmed.startsWith('*)')) break;
    const file = trimmed.split(/\s+/)[0];

    if (file) files.push(file);
  }

  return files;
};

let failed = false;
const models = [];

for (const name of specs) {
  const spec = `specs/${name}`;
  const files = parseModelledFiles(spec);

  if (files.length === 0) {
    process.stderr.write(`FAIL ${spec}: missing "Code it stands for:" file list\n`);
    failed = true;
    continue;
  }

  for (const file of files) {
    if (!existsSync(file)) {
      process.stderr.write(`FAIL ${spec}: modelled file does not exist: ${file}\n`);
      failed = true;
    }
  }

  models.push({ spec, files });
}

const baseRef = process.argv[2];
const headRef = process.argv[3] ?? 'HEAD';

if (baseRef) {
  const mergeBase = spawnSync('git', ['merge-base', baseRef, headRef], { encoding: 'utf8' });
  const diffFrom = mergeBase.status === 0 && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : baseRef;
  const diff = spawnSync('git', ['diff', '--name-only', diffFrom, headRef], { encoding: 'utf8' });

  if (diff.status !== 0) {
    process.stderr.write(`FAIL git diff against ${diffFrom} failed: ${diff.stderr}\n`);
    process.exit(1);
  }

  const changed = new Set(
    diff.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );

  for (const { spec, files } of models) {
    const touched = files.filter((file) => changed.has(file));

    if (touched.length > 0 && !changed.has(spec)) {
      process.stderr.write(
        `FAIL ${spec}: modelled code changed (${touched.join(', ')}) without updating ${spec}. ` +
          `Re-confirm ${spec} against the code and update it in this PR.\n`,
      );
      failed = true;
    }
  }
}

if (!failed) {
  process.stdout.write(`ok   TLA+ drift check (${models.length} models${baseRef ? `, base ${baseRef}` : ''})\n`);
}

process.exitCode = failed ? 1 : 0;
