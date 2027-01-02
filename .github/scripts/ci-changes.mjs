// Prints which of CI's jobs a change can affect, one `<job>=<true|false>` line each, for $GITHUB_OUTPUT:
//   ci-changes.mjs [<base commit>]
// It fails open: without a base, or for a file that no rule knows, every job runs. `checks` and `leaks` always run, and
// have no line here: lint, types, format, unused code, the models' drift, and the tests that need no Docker.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/** A job's ID in .github/workflows/ci.yml, with `_` for `-`. */
export const JOBS = ['web', 'tunnels', 'tunnels_up', 'models', 'test', 'random'];

/** The first rule that knows a file says which jobs it affects. */
const RULES = [
  // Only people and agents read these. A prompt of the server is a `.md` too, so each place is named.
  [
    /^(docs|\.agents|\.claude|\.vscode)\/|^[^/]+\.md$|^(protocol|server|web|tunnels)\/AGENTS\.md$|^deploy\/README\.md$/,
    [],
  ],
  [/(^|\/)package\.json$/, JOBS],
  [/^protocol\//, ['web', 'test', 'random']],
  [/^web\//, ['web']],
  // The browser tests run the built app on the real server, started by server/test/support/browser-server.ts.
  [/^server\/(src|test\/support)\//, ['web', 'test', 'random']],
  [/^server\/test\/random\//, ['test', 'random']],
  [/^server\/test\//, ['test']],
  [/^specs\//, ['models']],
  // The Dockerfile of the tests runs it.
  [/^deploy\/sandbox-exec\.sh$/, ['tunnels', 'tunnels_up', 'test']],
  [/^(tunnels|deploy)\//, ['tunnels', 'tunnels_up']],
];

/**
 * The jobs to run.
 * @param {string[] | null} files What changed, or null when that is not known.
 * @param {Set<string>} modelled Every word of the models in specs/. A file that one names affects `models`.
 * @returns {Set<string>}
 */
export function affected(files, modelled) {
  // No files is no answer either: a change has some.
  if (!files?.length) return new Set(JOBS);

  return new Set(
    files.flatMap((file) => {
      const rule = RULES.find(([pattern]) => pattern.test(file));
      if (!rule) console.error(`Every job runs: no rule knows ${file}`);

      return [...(rule?.[1] ?? JOBS), ...(modelled.has(file) ? ['models'] : [])];
    }),
  );
}

/**
 * What changed since a commit, or null when Git can't say.
 * @param {string} base
 * @returns {string[] | null}
 */
export function changedSince(base) {
  // Without renames, a file that moved counts at its old place too. `-z` leaves unusual names unquoted.
  const { status, stdout, stderr } = spawnSync('git', ['diff', '-z', '--name-only', '--no-renames', base, 'HEAD'], {
    encoding: 'utf8',
  });

  if (status === 0) return stdout.split('\0').filter(Boolean);
  console.error(`Every job runs: no diff against ${base}. ${stderr}`);

  return null;
}

/** Every word of the models in specs/: each lists the code that it stands for, one path to a line. */
export const modelWords = () =>
  new Set(
    readdirSync('specs')
      .filter((name) => name.endsWith('.tla'))
      .flatMap((name) => readFileSync(`specs/${name}`, 'utf8').split(/\s+/)),
  );

if (import.meta.main) {
  const [base] = process.argv.slice(2);
  const jobs = affected(base ? changedSince(base) : null, modelWords());
  for (const job of JOBS) console.log(`${job}=${jobs.has(job)}`);
}
