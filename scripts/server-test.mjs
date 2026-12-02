/**
 * Path: scripts/server-test.mjs
 * Used by: server/package.json (pnpm --filter server test).
 * Purpose: Runs the server test suite with Node's test runner, and when CI_RETRY_FLAKES=1 reruns only failed tests once with loud warnings and a GitHub step summary entry.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

const RerunEntry = z.lazy(() =>
  z.object({
    name: z.string().optional(),
    passed_on_attempt: z.number().optional(),
    children: z.array(RerunMap).optional(),
  }),
);

const RerunMap = z.record(z.string(), RerunEntry);
const RerunState = z.array(RerunMap);

const files = readdirSync('test')
  .filter((name) => name.endsWith('.test.ts'))
  .toSorted()
  .map((name) => `test/${name}`);

const shard = process.env.TEST_SHARD || '1/1';
const concurrency = String(Math.max(6, availableParallelism() - 1));
const retry = process.env.CI_RETRY_FLAKES === '1';
const stateFile = join(tmpdir(), `server-test-rerun-${process.pid}.json`);

const baseArgs = [
  '--experimental-strip-types',
  '--test',
  `--test-shard=${shard}`,
  `--test-concurrency=${concurrency}`,
  ...(retry ? [`--test-rerun-failures=${stateFile}`] : []),
  ...files,
];

const collectFlakes = (map, out, prefix = []) => {
  for (const [location, entry] of Object.entries(map)) {
    const name = [...prefix, entry.name].filter(Boolean).join(' > ');

    if ((entry.passed_on_attempt ?? 0) > 0) out.push({ location, name: name || location });

    for (const child of entry.children ?? []) collectFlakes(child, out, name ? [name] : prefix);
  }
};

const run = () => spawnSync(process.execPath, baseArgs, { stdio: 'inherit' });

try {
  rmSync(stateFile, { force: true });
  const first = run();

  if (first.error) throw first.error;

  if (first.status === 0 || !retry || !existsSync(stateFile)) {
    process.exitCode = first.status ?? 1;
  } else {
    process.stdout.write(`\n::warning::Server test shard ${shard} failed; rerunning failed tests once\n`);
    const second = run();

    if (second.error) throw second.error;
    process.exitCode = second.status ?? 1;

    if (second.status === 0) {
      const parsed = RerunState.safeParse(JSON.parse(readFileSync(stateFile, 'utf8')));
      const latest = parsed.success ? parsed.data.at(-1) : undefined;
      const flakes = [];

      if (latest) collectFlakes(latest, flakes);

      const reported = flakes.length > 0 ? flakes : [{ location: 'unknown', name: 'unnamed test (see log above)' }];

      for (const flake of reported) {
        process.stdout.write(
          `::warning::Flaky test passed on retry (shard ${shard}): ${flake.name} (${flake.location})\n`,
        );
      }

      const summary = process.env.GITHUB_STEP_SUMMARY;

      if (summary) {
        const rows = reported.map(({ name, location }) => `| ${name.replaceAll('|', '\\|')} | \`${location}\` |`);
        appendFileSync(
          summary,
          `\n### Flaky tests (passed on retry, shard ${shard})\n\n| Test | Location |\n| --- | --- |\n${rows.join('\n')}\n`,
        );
      }
    }
  }
} finally {
  rmSync(stateFile, { force: true });
}
