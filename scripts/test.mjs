// Runs the test suite in Docker Compose; each flag swaps one double for the real service (--e2b: billed E2B sandboxes,
// --vm: sandboxes on a server of our own (sandbox-host/), --github: real GitHub on the scratch repository, --anthropic,
// --google, --openai: that provider's billed real models), and flags compose. Given test files, runs only those.
// `--shard=1/2` runs that part of the test files, as CI's runners each do.
// Refuses to start while another checkout's run is up.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// What each flag needs from the environment, and what it sets. Its variables reach the tests only when it is on, and a
// provider's live tests run whenever its key does.
const FLAGS = {
  '--e2b': { needs: ['E2B_API_KEY'], sets: { WORKSPACE_BACKEND: 'e2b' } },
  '--vm': {
    needs: ['SANDBOX_HOST_URL', 'SANDBOX_HOST_TOKEN', 'SANDBOX_HOST_DISK_KEY'],
    sets: { WORKSPACE_BACKEND: 'vm' },
  },
  '--github': { needs: ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_PRIVATE_KEY'], sets: { GITHUB_BACKEND: 'github' } },
  '--anthropic': { needs: ['ANTHROPIC_API_KEY'] },
  '--google': { needs: ['GEMINI_API_KEY'] },
  '--openai': { needs: ['OPENAI_API_KEY'] },
};

const args = process.argv.slice(2);
const files = args.filter((arg) => arg.endsWith('.test.ts'));
const shard = args.find((arg) => /^--shard=\d+\/\d+$/.test(arg));
const flags = new Set(args.filter((arg) => arg !== shard && !files.includes(arg)));

if (shard && files.length > 0) throw new Error('--shard splits the whole suite, so it takes no test files');

if ([...flags].some((flag) => !Object.hasOwn(FLAGS, flag))) {
  throw new Error(
    'Usage: bun run test [--e2b] [--vm] [--github] [--anthropic] [--google] [--openai] [--shard=1/2 | server/test/<folder>/<name>.test.ts …]',
  );
}

const env = { ...process.env, WORKSPACE_BACKEND: 'docker', GITHUB_BACKEND: 'fake' };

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

/** Uses up the sandbox server's memory while sandboxes work, which only a program on the server itself can. */
function torture() {
  const host = process.env.SANDBOX_HOST_SSH;

  if (!host) {
    console.warn('Not run: the memory cases, which need SANDBOX_HOST_SSH, the name ssh knows the sandbox server by.');

    return 0;
  }

  const files = spawnSync('tar', ['-cf', '-', '-C', 'sandbox-host/test', 'checker.py', 'torture.py']);
  const there = 'cd "$(mktemp -d)" && tar -xf - && python3 -u torture.py quick; ended=$?; rm -r "$PWD"; exit $ended';

  return (
    spawnSync('ssh', [host, `sudo bash -c '${there}'`], {
      input: files.stdout,
      stdio: ['pipe', 'inherit', 'inherit'],
    }).status ?? 1
  );
}

try {
  // Built first, by name: the other services run this image, and Compose would try to pull it before building it.
  const built = spawnSync('docker', [...compose, 'build', 'sandbox'], { stdio: 'inherit', env });

  if (built.error) throw built.error;

  // Without files, the image's own command runs every suite.
  const paths = files.map((file) => file.replace(/^server\//, './'));
  const inServer = files.length > 0 ? ['--workdir', '/app/server'] : [];
  let only = files.length > 0 ? ['bun', 'test', '--parallel', '--timeout', '120000', ...paths] : [];
  // `test:inside`, with each of its two runs cut down to this part.
  if (shard) only = ['sh', '-c', `bun test ${shard} && bun run --cwd server test ${shard}`];

  const result =
    built.status === 0
      ? spawnSync('docker', [...compose, 'run', '--rm', ...inServer, 'tests', ...only], { stdio: 'inherit', env })
      : built;

  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;

  if (process.exitCode === 0 && flags.has('--vm') && files.length === 0) process.exitCode = torture();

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
