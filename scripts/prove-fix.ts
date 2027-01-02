// Proves that a test catches the bug it was written for: it must fail on the code before the fix, and pass on HEAD.
// The older code is checked out into a temporary worktree, which gets the test as HEAD has it.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `bun scripts/prove-fix.ts --base <ref> [--with <file>]… <test file>
  <test file>  in server/test, protocol/test or web/test, as HEAD has it
  --base       the code before the fix, such as HEAD~1
  --with       another file of HEAD's that the test needs, such as a helper in server/test/support
Exits with 0 when the fix is proved, 1 when the test passes on the base too, 2 when it fails on HEAD, and 3 when it could
not be run.`;

const EXIT = { proved: 0, passedOnBase: 1, failedOnHead: 2, setup: 3 };

/** What stops a proof from being made, which says nothing about the fix. */
class SetupError extends Error {}

function git(...args: string[]): string {
  const { status, stdout, stderr } = spawnSync('git', args, { encoding: 'utf8' });

  if (status !== 0) throw new SetupError(`git ${args.join(' ')}: ${stderr.trim()}`);

  return stdout.trim();
}

/** Passes on what a command prints, and returns it. */
async function passOn(from: ReadableStream<Uint8Array>, to: NodeJS.WriteStream): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';

  for await (const chunk of from) {
    to.write(chunk);
    text += decoder.decode(chunk, { stream: true });
  }

  return text;
}

let activeChild: Bun.Subprocess | undefined;
let interrupted = false;

async function run(command: string[], cwd: string) {
  if (interrupted) throw new SetupError('Interrupted.');
  const child = Bun.spawn(command, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  activeChild = child;
  try {
    const output = await Promise.all([passOn(child.stdout, process.stdout), passOn(child.stderr, process.stderr)]);
    const code = await child.exited;
    if (interrupted) throw new SetupError('Interrupted.');

    return { code, output: output.join('\n') };
  } finally {
    if (activeChild === child) activeChild = undefined;
  }
}

/**
 * Runs the test in a checkout. Only tests that ran count: one that could not be loaded, for want of a helper or of
 * Docker, would look like a bug that was caught, and one that was skipped like a fix that works.
 */
async function passes(test: string, checkout: string): Promise<boolean> {
  const isServers = test.startsWith('server/');
  const { code, output } = await run(
    ['bun', ...(isServers ? ['scripts/test.mjs', test] : ['test', `./${test}`])],
    checkout,
  );
  const count = (what: string) => Number(new RegExp(`^\\s*(\\d+) ${what}s?$`, 'm').exec(output)?.[1] ?? 0);

  if (count('error') > 0)
    throw new SetupError(`${test} could not be loaded. If it needs a new helper, name that with --with.`);
  if (count('fail') > 0) return false;
  if (code !== 0 || count('pass') === 0) throw new SetupError(`No test of ${test} ran to its end.`);

  return true;
}

/** A checkout of `commit` with HEAD's `files` in it, which takes everything it made along when it is disposed of. */
async function olderCheckout(commit: string, files: string[]) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'cloud-swe-prove-')));

  const checkout = {
    path,
    async [Symbol.asyncDispose]() {
      // The project and image names that scripts/test.mjs gives a checkout.
      const project = `cloud-swe-tests-${createHash('sha256').update(path).digest('hex').slice(0, 8)}`;
      // Tear down containers and network before removing the worktree and image, so an interrupted run never blocks later ones.
      spawnSync('docker', ['compose', '--project-name', project, 'down', '--remove-orphans', '--timeout', '0'], {
        cwd: path,
        stdio: 'ignore',
      });
      spawnSync('docker', ['image', 'rm', '--force', `${project}-sandbox`], { stdio: 'ignore' });
      spawnSync('git', ['worktree', 'remove', '--force', path], { stdio: 'ignore' });
      await rm(path, { recursive: true, force: true });
      git('worktree', 'prune');
    },
  };

  try {
    git('worktree', 'add', '--quiet', '--detach', path, commit);
    for (const file of files) await cp(file, join(path, file));

    return checkout;
  } catch (error) {
    await checkout[Symbol.asyncDispose]();
    throw error;
  }
}

const normalize = (file: string) => file.replace(/^(?:\.\/)+/, '');

async function prove(base: string, rawTest: string, rawHelpers: string[]): Promise<number> {
  const test = normalize(rawTest);
  const helpers = rawHelpers.map(normalize);
  if (!/^(server|protocol|web)\/test\/.+\.test\.ts$/.test(test)) throw new SetupError(USAGE);
  process.chdir(git('rev-parse', '--show-toplevel'));
  // The proof is about two commits, so nothing else may be in it.
  if (git('status', '--porcelain') !== '') throw new SetupError('Commit your changes first: the proof runs HEAD.');
  const files = [test, ...helpers];
  for (const file of files) git('cat-file', '-e', `HEAD:${file}`);
  const commit = git('rev-parse', '--verify', `${base}^{commit}`);

  {
    await using older = await olderCheckout(commit, files);

    // The server's tests install what they need in their image.
    if (!test.startsWith('server/')) {
      const { code } = await run(['bun', 'install', '--frozen-lockfile', '--ignore-scripts'], older.path);
      if (code !== 0) throw new SetupError(`The packages of ${base} could not be installed.`);
    }

    if (await passes(test, older.path)) {
      console.log(`\nNot proved: ${test} passes on ${base} too, so it does not catch the bug.`);

      return EXIT.passedOnBase;
    }
  }

  if (!(await passes(test, process.cwd()))) {
    console.log(`\nNot proved: ${test} fails on HEAD.`);

    return EXIT.failedOnHead;
  }

  console.log(`\nProved: ${test} fails on ${base} and passes on HEAD. Check above that it failed for the bug's sake.`);

  return EXIT.proved;
}

// Ctrl-C or SIGTERM stops the active command so `await using` tears down the containers, image and worktree cleanly.
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    interrupted = true;
    activeChild?.kill(signal);
  });

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { base: { type: 'string' }, with: { type: 'string', multiple: true } },
  });
  const [test, ...rest] = positionals;

  if (!values.base || !test || rest.length > 0) throw new SetupError(USAGE);
  process.exitCode = await prove(values.base, test, values.with ?? []);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = EXIT.setup;
}
