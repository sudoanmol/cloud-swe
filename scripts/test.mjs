/**
 * Path: scripts/test.mjs
 * Used by: package.json (bun run test).
 * Purpose: Runs the test suite in Docker Compose; each flag swaps one double for the real service (--e2b: billed E2B sandboxes, --github: real GitHub on the scratch repository, --anthropic: the billed real model), and flags compose. Refuses to start while another checkout's run is up.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// What each flag needs from the environment, and what it sets. Its variables reach the tests only when it is on.
const FLAGS = {
  '--e2b': { needs: ['E2B_API_KEY'], sets: { WORKSPACE_BACKEND: 'e2b' } },
  '--github': { needs: ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_PRIVATE_KEY'], sets: { GITHUB_BACKEND: 'github' } },
  '--anthropic': { needs: ['ANTHROPIC_API_KEY'], sets: { MODEL_BACKEND: 'anthropic' } },
};

const flags = new Set(process.argv.slice(2));

if ([...flags].some((flag) => !Object.hasOwn(FLAGS, flag))) {
  throw new Error('Usage: bun run test [--e2b] [--github] [--anthropic]');
}

const env = { ...process.env, WORKSPACE_BACKEND: 'docker', GITHUB_BACKEND: 'fake', MODEL_BACKEND: 'scripted' };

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
  throw new Error(`Another checkout is running bun run test (${[...others].join(', ')}); wait for it to finish.`);

try {
  // Built first, by name: the other services run this image, and Compose would try to pull it before building it.
  const built = spawnSync('docker', [...compose, 'build', 'sandbox'], { stdio: 'inherit', env });

  if (built.error) throw built.error;

  const summary = process.env.GITHUB_STEP_SUMMARY;
  const runArgs = summary ? ['-v', `${summary}:${summary}`, '-e', `GITHUB_STEP_SUMMARY=${summary}`] : [];

  const result =
    built.status === 0
      ? spawnSync('docker', [...compose, 'run', '--rm', ...runArgs, 'tests'], { stdio: 'inherit', env })
      : built;

  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  // The sandbox doubles hold nothing worth a clean exit, so kill them instead of waiting out the 10 s stop grace period.
  const cleanup = spawnSync('docker', [...compose, 'down', '--remove-orphans', '--timeout', '0'], {
    stdio: 'inherit',
    env,
  });

  if (cleanup.status !== 0) process.exitCode = 1;
}
