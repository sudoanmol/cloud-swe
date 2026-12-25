import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { atLastCommit, worktreeScript } from '../../src/git/worktree.ts';
import { takeFrom } from '../../src/harness/threads.ts';

const branch = 'subagent/fix';

/** A home folder with a clone `app`, set up by `setup`, and a worktree of it beside. */
async function copied(
  setup: string,
  programs: Record<string, string> = {},
  run = 'exec bash -c "$1"',
  variables: (clone: string) => Record<string, string> = () => ({}),
) {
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
    env: { ...env, ...variables(clone), PATH: `${join(home, 'bin')}:${process.env.PATH}` },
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
    follow: (what: 'take' | 'remove') => {
      const report = takeFrom({ path: 'app-fix', clone: 'app', branch });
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

/** A program that comes before the real one of the same name. */
const fake = (name: string, script: string) => ({ [name]: `#!/bin/sh\n${script}\n` });

const START = `
  printf 'node_modules\\n.env\\n' > .gitignore; echo one > one; echo two > two; echo gone > gone
  touch -d '2020-01-01' one; git add -A; git commit -qm Start`;

test("a worktree begins at the checkout's last commit with its ignored files, and leaves the checkout alone", async () => {
  await using copy = await copied(`${START}
    printf '#!/bin/sh\\ntouch %s/hooked\\n' "$PWD" |
      tee .git/hooks/{post-checkout,post-index-change,reference-transaction} > .git/hooks/pre-commit
    echo stashed > two; git stash -q
    echo staged > two; git add two; echo changed >> two; rm gone; echo 'a new file' > 'new file'
    mkdir -p new node_modules/dep; echo x > new/x; git init -q inner; echo inner > inner/file
    echo dep > node_modules/dep/index.js; ln -s dep node_modules/link; echo KEY=1 > .env; touch -d '2020-01-01' .env
    chmod +x .git/hooks/*`);

  assert.equal(copy.status, 0, copy.stdout);
  assert.equal(copy.stdout.trim(), 'made');
  assert.equal(copy.state(), copy.before);
  assert.equal(
    copy.sh('cat two "new file" new/x; ls gone hooked 2>/dev/null || true'),
    'staged\nchanged\na new file\nx\n',
  );
  assert.equal(
    copy.sh(
      'git log --format=%s; git status --porcelain; cat two gone inner/file node_modules/dep/index.js',
      'app-fix',
    ),
    'Start\n?? inner/\ntwo\ngone\ninner\ndep\n',
    'another repository inside is left alone',
  );
  assert.match(
    copy.sh('stat -c %y one .env; readlink node_modules/link', 'app-fix'),
    /^2020-01-01.*\n2020-01-01.*\ndep\n$/,
  );

  // The parent merges beside its own uncommitted work. What comes later is taken by the same command.
  copy.sh('git reset -q');
  copy.sh(
    "echo more >> one; echo x > 'by subagent'; git add one 'by subagent'; git commit -qm Work --no-verify",
    'app-fix',
  );
  copy.follow('take');
  assert.equal(
    copy.sh("cat one 'by subagent' two; git log --format=%s"),
    'one\nmore\nx\nstaged\nchanged\nWork\nStart\n',
  );
  copy.sh('echo last >> one; git commit -qam Later --no-verify', 'app-fix');
  copy.follow('take');
  assert.equal(copy.sh('cat one'), 'one\nmore\nlast\n');
  // What isn't committed keeps the worktree from being removed.
  copy.sh('rm -rf inner; echo unsaved >> one', 'app-fix');
  assert.throws(() => copy.follow('remove'), /modified or untracked files/);
  // A commit that wasn't taken keeps the branch.
  copy.sh('git checkout -q one; echo end > end; git add end; git commit -qm End --no-verify', 'app-fix');
  assert.throws(() => copy.follow('remove'));
  copy.sh(`git worktree add -q ../app-fix ${branch}`);
  copy.follow('take');
  copy.follow('remove');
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

  assert.equal(copy.stdout.trim(), 'made');
  assert.equal(copy.sh('cat demo.pth', 'app-fix'), `${copy.path}\n`);
});

test('a submodule or a worktree inside the clone never leads back to the original', async () => {
  await using copy =
    await copied(`git init -q ../lib && git -C ../lib -c user.name=t -c user.email=t@t commit -q --allow-empty -m Lib
    git -c protocol.file.allow=always submodule --quiet add "$PWD/../lib" lib; echo .trees > .gitignore; git add -A
    git commit -qm Start; git worktree add -q .trees/other; echo x > .trees/other/x
    git -C lib -c user.name=t -c user.email=t@t commit -q --allow-empty -m Newer; echo x > lib/x`);

  assert.equal(copy.stdout.trim(), 'made');
  assert.equal(copy.sh('git status --porcelain; find . -mindepth 2 -name .git', 'app-fix'), '');
  assert.equal(copy.state(), copy.before);
});

test("nothing leads the clean-up to the parent's checkout: no variable of Git's, and no other branch", async () => {
  const uncommitted = 'echo draft > one; echo x > notes';

  await using copy = await copied(`${START}; ${uncommitted}`, {}, undefined, (clone) => ({
    GIT_WORK_TREE: clone,
    GIT_INDEX_FILE: join(clone, '.git', 'index'),
  }));

  assert.equal(copy.stdout.trim(), 'made');
  assert.equal(copy.state(), copy.before);
  assert.equal(copy.sh('cat one notes'), 'draft\nx\n');
  assert.equal(copy.sh('cat one; ls', 'app-fix'), 'one\ngone\none\ntwo\n');

  assert.throws(() => copy.sh(['set -e', ...atLastCommit(branch)].join('\n')));
  assert.equal(copy.sh('cat one notes'), 'draft\nx\n');
});

test('files that only root may delete, and submodules that Git is set to follow, stop no worktree', async () => {
  await using copy = await copied(
    `git init -q ../lib && git -C ../lib -c user.name=t -c user.email=t@t commit -q --allow-empty -m Lib
    git -c protocol.file.allow=always submodule --quiet add "$PWD/../lib" lib; git config submodule.recurse true
    ${START}; mkdir data; echo x > data/x`,
    {
      // As for a user who may not: Git fails, and works under `sudo -n`.
      ...fake('git', 'case "$ROOT $*" in " "*"clean "*) exit 1;; esac; PATH=${PATH#*:} exec git "$@"'),
      ...fake('sudo', 'shift; ROOT=1 exec "$@"'),
    },
  );

  assert.equal(copy.stdout.trim(), 'made');
  assert.equal(copy.sh('ls', 'app-fix'), 'gone\nlib\none\ntwo\n');
});

test("a worktree leaves the clone's settings alone, so nobody who writes them meanwhile stops it", async () => {
  await using copy = await copied(`${START}; git config branch.autoSetupMerge always; touch .git/config.lock`);
  assert.equal(copy.stdout.trim(), 'made');
});

test('a worktree that can not be made leaves nothing, and says why', async () => {
  const setup = `${START}; echo work >> one`;

  for (const [more, programs, why] of [
    ['', fake('df', 'echo Avail; echo 1000'), /too little room .* takes \d+ MB, and 0 MB can be used/],
    ['', fake('cp', '/bin/cp "$@"; echo "cp: No space left on device" >&2; exit 1'), /No space left/],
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

  assert.equal(copy.stdout.trim(), 'made');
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

  assert.match(copy.stdout, /made/);
  assert.match(copy.stdout, /too little room/);
});
