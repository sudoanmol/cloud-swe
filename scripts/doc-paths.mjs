/**
 * Path: scripts/doc-paths.mjs
 * Used by: package.json (pnpm lint).
 * Purpose: Fails when agent-facing markdown (AGENTS.md, docs/, package READMEs, repo skills) names a repo file or folder, in backticks or as a relative link, that no longer exists, so the prose that survives cannot drift from the code it points at.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

// Paths in prose start at one of these folders; anything else in backticks is code, a command or a URL.
const ROOTS = /^(?:\.github|\.agents|docs|ios|protocol|scripts|server|specs|tools)\//;

const docs = execFileSync('git', ['ls-files', '*.md'], { encoding: 'utf8' })
  .split('\n')
  .filter((file) => file && !file.startsWith('server/src/prompts/') && !file.includes('/vendor/'));

/** `a/{b,c}.ts` names a/b.ts and a/c.ts. */
const expand = (path) => {
  const braces = /^(.*)\{([^}]+)\}(.*)$/.exec(path);

  return braces ? braces[2].split(',').map((part) => `${braces[1]}${part}${braces[3]}`) : [path];
};

const missing = [];

for (const doc of docs) {
  const text = readFileSync(doc, 'utf8');
  const named = [];

  for (const [, code] of text.matchAll(/`([^`\n]+)`/g)) {
    // A path may carry a line (`a.ts:12`) or a symbol (`a.ts#x`); a glob or placeholder is not one file.
    const path = code.replace(/[:#].*$/, '').replace(/\/$/, '');

    if (ROOTS.test(path) && !/[*<>\s$]/.test(path)) named.push(...expand(path));
  }

  for (const [, link] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:|^#/.test(link)) continue;
    named.push(normalize(join(dirname(doc), link.replace(/#.*$/, ''))));
  }

  for (const path of named) if (!existsSync(path)) missing.push(`${doc}: ${path}`);
}

if (missing.length > 0) {
  process.stderr.write(
    `These docs name paths that do not exist. Fix the path or drop the line:\n${missing.join('\n')}\n`,
  );
  process.exitCode = 1;
}
