// Model-checks every TLA+ configuration in specs/ with everystate. `Model.cfg` must pass. `Model.Switch.cfg` brings one
// bug or assumption back and lists only what that should break, so its failure is the intended one and shows the check
// can fail. One whose first line ends in `Passes.` only has other bounds, and must pass too.
//
// Given a base ref, as CI does on a pull request, the slowest configuration runs only if its model, a file the model
// stands for, or what runs it changed since. Without one, as on `main` and here, everything runs.

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

import { codeOf } from './spec-files.mjs';

// What everystate reports when a model breaks a property, as opposed to a model or configuration that does not parse.
const BROKEN = new Set(['invariant', 'action-property', 'liveness', 'deadlock']);
let failed = false;

// About three minutes on CI's runner, most of the whole run.
const SLOW = 'SandboxHost.cfg';
const [base] = process.argv.slice(2);

/** Whether nothing that could change the slow configuration's result changed since the base. */
function untouched() {
  const diff = spawnSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' });

  // A base that git doesn't know must not skip anything.
  if (diff.status !== 0) throw new Error(`git diff against ${base} failed: ${diff.stderr}`);
  const changed = diff.stdout.split('\n');

  return ![
    `specs/${SLOW}`,
    'specs/SandboxHost.tla',
    ...codeOf(readFileSync('specs/SandboxHost.tla', 'utf8')),
    'scripts/verify.mjs',
    'scripts/spec-files.mjs',
    // The checker's version, and Bun's.
    'package.json',
    '.bun-version',
  ].some((file) => changed.includes(file));
}

const skip = base && untouched() ? SLOW : undefined;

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

for (const config of readdirSync('specs')
  .filter((name) => name.endsWith('.cfg'))
  .toSorted()) {
  if (config === skip) {
    process.stdout.write(`skip ${config}: neither its model nor a file it stands for changed since ${base}\n`);
    continue;
  }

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
