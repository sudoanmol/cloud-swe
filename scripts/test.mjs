/**
 * Path: scripts/test.mjs
 * Used by: package.json (pnpm test).
 * Purpose: Runs the test suite in Docker Compose, or only the test files named (`pnpm test server/test/x.test.ts`), always on a freshly built image; each flag swaps one double for the real service (--e2b: billed E2B sandboxes, --github: real GitHub on the scratch repository, --anthropic: the billed real model), and flags compose. Refuses to start while another checkout's run is up, clears this checkout's leftovers first, and tears down even on Ctrl-C.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// What each flag needs from the environment, and what it sets. Its variables reach the tests only when it is on.
const FLAGS = {
  '--e2b': { needs: ['E2B_API_KEY'], sets: { WORKSPACE_BACKEND: 'e2b' } },
  '--github': { needs: ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_PRIVATE_KEY'], sets: { GITHUB_BACKEND: 'github' } },
  '--anthropic': { needs: ['ANTHROPIC_API_KEY'], sets: { MODEL_BACKEND: 'anthropic' } },
};

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const files = args.filter((arg) => !arg.startsWith('--'));

if ([...flags].some((flag) => !Object.hasOwn(FLAGS, flag))) {
  throw new Error(
    'Usage: pnpm test [--e2b] [--github] [--anthropic] [protocol/test/x.test.ts | server/test/x.test.ts ...]',
  );
}

const outside = files.filter((file) => !/^(protocol|server)\/test\/[\w.-]+\.test\.ts$/.test(file));

if (outside.length > 0)
  throw new Error(`Name test files as protocol/test/x.test.ts or server/test/x.test.ts: ${outside.join(', ')}`);

// CLOUD_SWE_TEST_RUNNER unlocks compose.yaml, which refuses a direct `docker compose` that would read the root .env.
const env = {
  ...process.env,
  CLOUD_SWE_TEST_RUNNER: '1',
  WORKSPACE_BACKEND: 'docker',
  GITHUB_BACKEND: 'fake',
  MODEL_BACKEND: 'scripted',
};

for (const [flag, { needs, sets }] of Object.entries(FLAGS)) {
  if (!flags.has(flag)) {
    // Compose would otherwise read them from the root .env.
    for (const name of needs) env[name] = '';
    continue;
  }

  const missing = needs.filter((name) => !process.env[name]);

  if (missing.length > 0) throw new Error(`${flag} requires ${missing.join(' and ')} in the environment`);
  Object.assign(env, sets);
}

// One project per checkout, so parallel worktrees don't share or tear down each other's containers.
const project = `cloud-swe-tests-${createHash('sha256').update(process.cwd()).digest('hex').slice(0, 8)}`;

const compose = ['compose', '--project-name', project];

// Runs from other worktrees make timing-sensitive tests fail and fill the disk with images.
const running = spawnSync('docker', ['ps', '--format', '{{.Label "com.docker.compose.project"}}'], {
  encoding: 'utf8',
});

const others = new Set(
  (running.stdout ?? '').split('\n').filter((name) => name.startsWith('cloud-swe-tests-') && name !== project),
);

if (others.size > 0)
  throw new Error(`Another checkout is running pnpm test (${[...others].join(', ')}); wait for it to finish.`);

// The sandbox doubles hold nothing worth a clean exit, so kill them instead of waiting out the 10 s stop grace period.
// `compose down` leaves a one-off `run` container that is still up, so every container of the project goes first.
function down() {
  const listed = spawnSync('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`], {
    encoding: 'utf8',
  });

  const ids = (listed.stdout ?? '').split('\n').filter(Boolean);

  if (ids.length > 0) spawnSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' });

  return spawnSync('docker', [...compose, 'down', '--remove-orphans', '--timeout', '0'], { stdio: 'inherit', env });
}

// A run of this checkout that was killed leaves its containers up; they would hold the doubles' state.
down();

// Ctrl-C reaches Compose too, which stops the tests; staying alive lets the `finally` below tear down what it started.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => (process.exitCode = 130));

// Named files run alone; the build still runs first, since the image holds a copy of the source.
const selected = [
  ...files
    .filter((file) => file.startsWith('protocol/'))
    .map((file) => `node --experimental-strip-types --test ${file}`),
  ...(files.some((file) => file.startsWith('server/'))
    ? [
        'pnpm --filter server build:test',
        `cd server && TEST_FILES='${files.filter((file) => file.startsWith('server/')).join(' ')}' node ../scripts/server-test.mjs`,
      ]
    : []),
];

const command = selected.length > 0 ? ['sh', '-c', selected.join(' && ')] : [];

try {
  // Built first, by name: the other services run this image, and Compose would try to pull it before building it.
  const built = spawnSync('docker', [...compose, 'build', 'sandbox'], { stdio: 'inherit', env });

  if (built.error) throw built.error;

  const summary = process.env.GITHUB_STEP_SUMMARY;
  const runArgs = summary ? ['-v', `${summary}:${summary}`, '-e', `GITHUB_STEP_SUMMARY=${summary}`] : [];

  const result =
    built.status === 0
      ? spawnSync('docker', [...compose, 'run', '--rm', ...runArgs, 'tests', ...command], { stdio: 'inherit', env })
      : built;

  if (result.error) throw result.error;

  if (process.exitCode !== 130) process.exitCode = result.status ?? 1;
} finally {
  if (down().status !== 0) process.exitCode = 1;
}
