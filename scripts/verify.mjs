// Model-checks every TLA+ configuration in specs/ with everystate. `Model.cfg` must pass. `Model.Switch.cfg` brings one
// bug or assumption back and lists only what that should break, so its failure is the intended one and shows the check
// can fail. One whose first line ends in `Passes.` only has other bounds, and must pass too.
//
// With a configuration's name it checks only that one, and with `--except` before the name all the others.

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

// What everystate reports when a model breaks a property, as opposed to a model or configuration that does not parse.
const BROKEN = new Set(['invariant', 'action-property', 'liveness', 'deadlock']);
let failed = false;

/**
 * everystate's JSON report, its last line. When it printed nothing readable, or never started, the report has no
 * status, which passes neither kind of configuration: an exit code alone never counts as a checked model.
 */
function report(stdout) {
  const last = (stdout ?? '').trim().split('\n').at(-1);

  try {
    return (last ? JSON.parse(last) : undefined) ?? {};
  } catch {
    return {};
  }
}

const configs = readdirSync('specs')
  .filter((name) => name.endsWith('.cfg'))
  .toSorted();
const args = process.argv.slice(2);
const except = args[0] === '--except';
const [named, ...more] = except ? args.slice(1) : args;
// A name that is wrong would leave a model out, and nobody would know.
if (args.length > 0 && (!configs.includes(named) || more.length > 0))
  throw new Error('usage: bun run verify [[--except] <a .cfg file in specs/>]');

for (const config of configs.filter((name) => !named || (name === named) !== except)) {
  const [model, ...rest] = config.split('.');
  const mustFail = rest.length > 1 && !/^.*Passes\.\n/.test(readFileSync(`specs/${config}`, 'utf8'));

  const { status, stdout, error } = spawnSync(
    'bun',
    ['x', '--bun', 'everystate', '-json', '-workers', 'auto', '-config', config, `${model}.tla`],
    {
      cwd: 'specs',
      encoding: 'utf8',
    },
  );

  const result = report(stdout);
  const ok = !error && (mustFail ? BROKEN.has(result.status) : status === 0 && result.status === 'ok');
  failed ||= !ok;

  process.stdout.write(
    `${ok ? 'ok  ' : 'FAIL'} ${config}: ${result.status ?? error?.message ?? `no report, exit ${status}`}${result.name ? ` ${result.name}` : ''}, ` +
      `${result.distinct ?? '?'} states${mustFail ? ' (must break)' : ''}\n`,
  );

  // The steps to the broken state, when a model that must pass does not.
  if (!ok && result.trace)
    process.stdout.write(result.trace.map((step) => `       ${step.action ?? 'Init'}\n`).join(''));
}

process.exitCode = failed ? 1 : 0;
