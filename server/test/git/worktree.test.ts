import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { worktreeScript } from '../../src/git/worktree.ts';
import { takeFrom } from '../../src/harness/threads.ts';

const branch = 'subagent/fix';

/** A home folder with a clone `app`, set up by `setup`, and a worktree of it beside. */
async function copied(setup: string, programs: Record<string, string> = {}, run = 'exec bash -c "$1"') {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'worktree-')));
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' };
  const sh = (command: string, cwd = 'app') =>
    execFileSync('bash', ['-c', command], { cwd: join(home, cwd), env, encoding: 'utf8' });
  sh('git init -q -b main app && cd app && git config user.name t && git config user.email t@t', '.');
  sh(setup);
  const [clone, path] = [join(home, 'app'), join(home, 'app-fix')];
  const state = () =>
    sh('sha256sum .git/index; git -c core.hooksPath=/dev/null status --porcelain; git stash list; git rev-parse HEAD');
  const before = state();

  for (const [name, script] of Object.entries(programs))
    await mkdir(join(home, 'bin'), { recursive: true }).then(() =>
      writeFile(join(home, 'bin', name), script, { mode: 0o755 }),
    );

  // As the supervisor runs a command: in a process group of its own, which it can stop.
  const made = spawnSync('bash', ['-c', run, 'bash', worktreeScript({ clone, path, branch })], {
    cwd: home,
    env: { ...env, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
    encoding: 'utf8',
    timeout: 30_000,
  });

  return {
    ...made,
    sh,
    path,
    before,
    state,
    /** Runs what the report says, to take the work or to remove the worktree. */
    follow: (what: 'take' | 'remove', hasSnapshot: boolean) => {
      const report = takeFrom({ path: 'app-fix', clone: 'app', branch, hasSnapshot });
      const command = [...report.matchAll(/: `([^`]+)`/g)][what === 'take' ? 0 : 1]?.[1];
      assert.ok(command);

      return sh(`${command} 2>&1`, '.');
    },
    /** What there is of the worktree. */
    left: () =>
      sh(`ls -d ../app-fix 2>/dev/null; git for-each-ref refs/cloud-swe 'refs/heads/subagent/*'
        git worktree list | tail -n +2; ls .git/worktrees 2>/dev/null || true`),
    [Symbol.asyncDispose]: () => rm(home, { recursive: true, force: true }),
  };
}

const START = `
  printf 'node_modules\\n.env\\n' > .gitignore; echo one > one; echo two > two; echo gone > gone
  touch -d '2020-01-01' one; git add -A; git commit -qm Start`;

test('a worktree has every file of the checkout as it is, and leaves that alone', async () => {
  await using copy = await copied(`${START}
    printf '#!/bin/sh\\ntouch %s/hooked\\n' "$PWD" |
      tee .git/hooks/{post-checkout,post-index-change,reference-transaction} > .git/hooks/pre-commit
    echo stashed > two; git stash -q
    echo staged > one; git add one; echo changed >> one; rm gone; echo 'a new file' > 'new file'
    mkdir -p node_modules/dep; echo dep > node_modules/dep/index.js; ln -s dep node_modules/link; echo KEY=1 > .env
    chmod +x .git/hooks/*`);

  assert.equal(copy.status, 0, copy.stdout);
  assert.equal(copy.stdout.trim().split('\n').at(-1), 'made 1');
  assert.equal(copy.state(), copy.before);
  assert.equal(copy.sh('diff -r --no-dereference -x .git . ../app-fix; ls hooked 2>/dev/null || true'), '');
  assert.match(copy.sh('stat -c %y two; readlink node_modules/link', 'app-fix'), /\ndep\n$/);
  assert.equal(copy.sh('git status --porcelain; git log --format=%s', 'app-fix').split('\n')[1], 'Start');
  assert.match(copy.sh('git log -1 --format=%s', 'app-fix'), /Never push/);

  // The subagent and its parent both changed `one`. What comes later is taken by the same command.
  copy.sh("echo more >> one; echo x > 'by subagent'; git add -A; git commit -qm Work --no-verify", 'app-fix');
  copy.follow('take', true);
  assert.equal(
    copy.sh("cat one 'by subagent'; git diff --cached one | tail -1"),
    'staged\nchanged\nmore\nx\n+staged\n',
  );
  copy.sh('echo last >> one; git commit -qam Later --no-verify', 'app-fix');
  copy.follow('take', true);
  assert.equal(copy.sh('cat one; git log --oneline | wc -l'), 'staged\nchanged\nmore\nlast\n1\n');
  // Once more takes nothing, and what isn't committed keeps the worktree from being removed.
  copy.follow('take', true);
  copy.sh('echo unsaved >> one', 'app-fix');
  assert.throws(() => copy.follow('remove', true), /modified or untracked files/);
  copy.sh('git checkout -q one', 'app-fix');
  copy.follow('remove', true);
  assert.equal(copy.left(), '');
});

test('a worktree of a clean checkout has nothing to keep apart, and is merged', async () => {
  await using copy = await copied(`${START}; echo KEY=1 > .env`);
  assert.equal(copy.stdout.trim(), 'made 0');
  assert.match(copy.sh('stat -c %y one; cat .env', 'app-fix'), /^2020-01-01.*\nKEY=1\n$/);
  copy.sh('echo more >> one; git commit -qam Work', 'app-fix');
  copy.follow('take', false);
  assert.equal(copy.sh('git log -1 --format=%s; cat one'), 'Work\none\nmore\n');
  copy.follow('remove', false);
  assert.equal(copy.left(), '');
});

test("a Python environment in the copy runs the copy's code", async () => {
  await using copy = await copied(`echo .venv > .gitignore; echo original > demo; mkdir -p .venv/bin
    echo 'home = /usr/bin' > .venv/pyvenv.cfg; echo "$PWD" > .venv/demo.pth; echo "$PWD-web/x" >> .venv/demo.pth
    printf '#!/bin/sh\\ncat %s/demo\\n' "$PWD" > .venv/bin/demo; chmod +x .venv/bin/demo; git add -A; git commit -qm Start`);

  copy.sh('echo changed > demo', 'app-fix');
  assert.equal(copy.sh('.venv/bin/demo', 'app-fix'), 'changed\n');
  assert.equal(copy.sh('.venv/bin/demo'), 'original\n');
  assert.equal(copy.sh('cat .venv/demo.pth', 'app-fix'), `${copy.path}\n${copy.path.replace(/-fix$/, '-web/x')}\n`);
});

test('a Python environment can be the checkout itself', async () => {
  await using copy = await copied(`echo 'home = /usr/bin' > pyvenv.cfg; echo "$PWD" > demo.pth
    printf '*\n' > .gitignore; git add -f .gitignore; git commit -qm Start`);

  assert.equal(copy.stdout.trim(), 'made 0');
  assert.equal(copy.sh('cat demo.pth', 'app-fix'), `${copy.path}\n`);
});

test('a submodule or a worktree inside the clone never leads back to the original', async () => {
  await using copy =
    await copied(`git init -q ../lib && git -C ../lib -c user.name=t -c user.email=t@t commit -q --allow-empty -m Lib
    git -c protocol.file.allow=always submodule --quiet add "$PWD/../lib" lib; echo .trees > .gitignore; git add -A
    git commit -qm Start; git worktree add -q .trees/other; echo x > .trees/other/x`);

  assert.equal(copy.stdout.trim(), 'made 0');
  assert.equal(copy.sh('git status --porcelain; find . -mindepth 2 -name .git', 'app-fix'), '');
  assert.equal(copy.state(), copy.before);
});

/** A program that comes before the real one of the same name. */
const fake = (name: string, script: string) => ({ [name]: `#!/bin/sh\n${script}\n` });

test('a worktree that can not be made leaves nothing, and says why', async () => {
  const setup = `${START}; echo work >> one`;

  for (const [more, programs, why] of [
    ['', fake('df', 'echo Avail; echo 1000'), /too little room .* takes \d+ MB, and 0 MB can be used/],
    ['', fake('cp', '/bin/cp "$@"; echo "cp: No space left on device" >&2; exit 1'), /No space left/],
    // Git can't add a repository without a commit.
    ['; git init -q inner', {}, /inner.* does not have a commit/],
    ['; mkdir ../app-fix ../app-fix/mine', {}, /a folder of that name/],
  ] as const) {
    await using copy = await copied(setup + more, programs);
    assert.ok(copy.status);
    assert.match(copy.stdout, why);
    assert.equal(copy.left(), more.includes('mine') ? '../app-fix\n' : '');
    assert.equal(copy.state(), copy.before);
  }
});

test('files that a running program takes away meanwhile are no failure', async () => {
  await using copy = await copied(START, {
    ...fake('cp', '/bin/cp "$@"; echo "cp: x: No such file or directory" >&2; exit 1'),
    ...fake('du', '/usr/bin/du "$@"; echo "du: x: No such file or directory" >&2; exit 1'),
  });

  assert.equal(copy.stdout.trim(), 'made 0');
});

test('a copy that is stopped leaves nothing, also when the removal takes longer than a stop may', async () => {
  await using copy = await copied(
    START,
    { ...fake('cp', 'touch copying; exec sleep 60'), ...fake('rm', 'sleep 1; exec /bin/rm "$@"') },
    `setsid bash -c "$1" & until [ -e app/copying ]; do sleep 0.05; done; [ -d app-fix ] && echo began
     kill -TERM -- -$!; sleep 0.3; kill -KILL -- -$!; wait; flock app/.git true`,
  );

  assert.match(copy.stdout, /began/);
  assert.equal(copy.left(), '');
});

test('copies made at once count on the free space one after the other', async () => {
  // Room for one: the first takes it.
  await using copy = await copied(
    START,
    fake('df', 'echo Avail; if ls -d ../app-*/one >/dev/null 2>&1; then echo 1000; else echo 9999999; fi'),
    `second=$(printf %s "$1" | sed 's#app-fix#app-two#g; s#subagent/fix#subagent/two#g')
     bash -c "$1" > first & bash -c "$second" > second & wait; cat first second`,
  );

  assert.match(copy.stdout, /made 0/);
  assert.match(copy.stdout, /too little room/);
});
