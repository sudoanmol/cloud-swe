// Runs the test suite in Docker Compose; each flag swaps one double for the real service (--github: real GitHub on the
// scratch repository, --anthropic, --google, --openai, --opencode, --opencode-go: that provider's billed real models), and
// flags compose. Given test files, runs only those. `--shard 1/3` runs the first of three parts of the server's tests, each
// of which takes about as long (test-timings.json), and `--update-timings` runs them all and measures them for that again.
// Refuses to start while another checkout's run is up.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

// What each flag needs from the environment, and what it sets. Its variables reach the tests only when it is on, and a
// provider's live tests run whenever its key does.
const FLAGS = {
  '--github': { needs: ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_PRIVATE_KEY'], sets: { GITHUB_BACKEND: 'github' } },
  '--anthropic': { needs: ['ANTHROPIC_API_KEY'] },
  '--google': { needs: ['GEMINI_API_KEY'] },
  '--openai': { needs: ['OPENAI_API_KEY'] },
  // One key pays at both, so each says that it is meant.
  '--opencode': { needs: ['OPENCODE_API_KEY'], sets: { OPENCODE: '1' } },
  '--opencode-go': { needs: ['OPENCODE_API_KEY'], sets: { OPENCODE_GO: '1' } },
};

const USAGE = `Usage: bun run test [${Object.keys(FLAGS).join('] [')}] [--shard <part>/<parts> | --update-timings | server/test/<folder>/<name>.test.ts …]`;

const { values, positionals: files } = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(Object.keys(FLAGS).map((flag) => [flag.slice(2), { type: 'boolean' }])),
    shard: { type: 'string' },
    'update-timings': { type: 'boolean' },
  },
});

const { shard, 'update-timings': updates } = values;
const [, part, parts] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard ?? '1/1') ?? [];

if (
  files.some((file) => !file.endsWith('.test.ts')) ||
  !(Number(part) <= Number(parts)) ||
  [shard, updates, files.length > 0].filter(Boolean).length > 1
)
  throw new Error(USAGE);

const env = { ...process.env, WORKSPACE_BACKEND: 'docker', GITHUB_BACKEND: 'fake' };

// Compose would otherwise read them from the root .env.
for (const { needs, sets = {} } of Object.values(FLAGS))
  for (const name of [...needs, ...Object.keys(sets)]) env[name] = '';

for (const [flag, { needs, sets }] of Object.entries(FLAGS)) {
  if (!values[flag.slice(2)]) continue;
  const missing = needs.filter((name) => !process.env[name]);

  if (missing.length > 0) throw new Error(`${flag} requires ${missing.join(' and ')} in the environment`);
  for (const name of needs) env[name] = process.env[name];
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

  // Without files or a shard, the image's own command runs every suite. Bun gives each file to exactly one shard, also a
  // file that has no timing yet.
  const isPart = Boolean(shard || updates) || files.length > 0;
  const inServer = isPart ? ['--workdir', '/app/server'] : [];
  // The new timings are written to the checkout, not to the container.
  const volume = updates ? ['--volume', `${process.cwd()}/scripts:/app/scripts`] : [];
  const only = isPart
    ? ['bun', 'test', '--parallel', '--timeout', '120000', '--timings', '../scripts/test-timings.json']
    : [];
  if (shard) only.push('--shard', shard);
  if (updates) only.push('--update-timings');
  if (isPart) only.push(...(files.length > 0 ? files.map((file) => file.replace(/^server\//, './')) : ['./test']));

  const result =
    built.status === 0
      ? spawnSync('docker', [...compose, 'run', '--rm', ...inServer, ...volume, 'tests', ...only], {
          stdio: 'inherit',
          env,
        })
      : built;

  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;

  // Every test shares the sandbox container, so one that died explains a run of `sandbox_unreachable` failures.
  if (process.exitCode !== 0) {
    spawnSync('docker', [...compose, 'ps', '--all', 'sandbox'], { stdio: 'inherit', env });
    spawnSync('docker', [...compose, 'logs', '--tail', '40', 'sandbox'], { stdio: 'inherit', env });
  }
} finally {
  // The sandbox doubles hold nothing worth a clean exit, so kill them instead of waiting out the 10 s stop grace period.
  const cleanup = spawnSync('docker', [...compose, 'down', '--remove-orphans', '--timeout', '0'], {
    stdio: 'inherit',
    env,
  });

  if (cleanup.status !== 0) process.exitCode = 1;
}
