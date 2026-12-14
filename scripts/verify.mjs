/**
 * Path: scripts/verify.mjs
 * Used by: package.json (pnpm verify).
 * Purpose: Model-checks every TLA+ configuration in specs/ with everystate. `Model.cfg` must pass. `Model.Switch.cfg` brings one bug or assumption back and lists only what that should break, so its failure is the intended one and shows the check can fail.
 */

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// What everystate reports when a model breaks a property, as opposed to a model or configuration that does not parse.
const BROKEN = new Set(['invariant', 'action-property', 'liveness', 'deadlock']);
let failed = false;

/** everystate's JSON report, its last line, or an empty one when it printed nothing readable (or never started). */
function report(stdout) {
  const last = (stdout ?? '').trim().split('\n').at(-1);

  try {
    return last ? JSON.parse(last) : {};
  } catch {
    return {};
  }
}

for (const config of readdirSync('specs').filter((name) => name.endsWith('.cfg'))) {
  const [model, ...rest] = config.split('.');
  const mustFail = rest.length > 1;

  const { status, stdout, error } = spawnSync(
    'everystate',
    ['-json', '-workers', 'auto', '-config', config, `${model}.tla`],
    {
      cwd: 'specs',
      encoding: 'utf8',
    },
  );

  const result = report(stdout);
  const ok = !error && (mustFail ? BROKEN.has(result.status) : status === 0);
  failed ||= !ok;

  process.stdout.write(
    `${ok ? 'ok  ' : 'FAIL'} ${config}: ${result.status ?? error?.message ?? `exit ${status}`}${result.name ? ` ${result.name}` : ''}, ` +
      `${result.distinct ?? '?'} states${mustFail ? ' (must break)' : ''}\n`,
  );

  // The steps to the broken state, when a model that must pass does not.
  if (!ok && result.trace)
    process.stdout.write(result.trace.map((step) => `       ${step.action ?? 'Init'}\n`).join(''));
}

process.exitCode = failed ? 1 : 0;
