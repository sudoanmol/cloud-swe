// Checks that every file named in a TLA+ model's "Code it stands for:" list exists. Given a base ref, also fails when
// one of those files changed since it and the model didn't.

import { existsSync } from 'node:fs';

const [base] = process.argv.slice(2);
const changed = new Set(base ? (await Bun.$`git diff --name-only ${base}...HEAD`.text()).trim().split('\n') : []);
const problems = [];

for (const spec of new Bun.Glob('specs/*.tla').scanSync()) {
  const [, list = ''] = /Code it stands for:\n([^]*?)\n\s*(?:\n|\*\))/.exec(await Bun.file(spec).text()) ?? [];

  const files = list
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean);

  if (files.length === 0) problems.push(`${spec} has no "Code it stands for:" list`);

  for (const file of files) {
    if (!existsSync(file)) problems.push(`${spec} names ${file}, which doesn't exist`);

    if (changed.has(file) && !changed.has(spec))
      problems.push(`${file} changed: re-read ${spec} against it, and update the model or its "Last confirmed" line`);
  }
}

for (const problem of problems) console.error(`FAIL ${problem}`);
process.exitCode = problems.length > 0 ? 1 : 0;
