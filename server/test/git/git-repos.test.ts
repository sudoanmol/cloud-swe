import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { cloneScript } from '../../src/git/clone.ts';
import { dropRepo, keepRepo, registerRepo, setBaseRepo } from '../../src/git/repos.ts';
import { sandboxReplacedNotice } from '../../src/sessions/workspace-ready.ts';
import { baseRepo, storedSession } from '../support/fakes.ts';
import { waitFor } from '../support/rig.ts';

test('the repo inventory keeps one base and refuses clashes', () => {
  const store = storedSession();
  const one = 'https://github.com/octo/one';
  const two = 'https://github.com/octo/two';

  registerRepo(store, one, 'one');
  assert.equal(store.repos().baseUrl, one);
  registerRepo(store, one, 'one');
  assert.equal(store.repos().repos.length, 1);
  assert.throws(() => registerRepo(store, one, 'elsewhere'), /already checked out/);
  assert.throws(() => registerRepo(store, two, 'one'), /already used/);
  registerRepo(store, two, 'two');
  assert.throws(() => setBaseRepo(store, 'https://github.com/octo/never'), /not registered/);
  setBaseRepo(store, two);
  assert.equal(store.repos().baseUrl, two);
});

test('only the call that registered a repository is told so, and one that is there stays registered', () => {
  const store = storedSession();
  const url = 'https://github.com/octo/one';
  assert.equal(registerRepo(store, url, 'one'), true);
  assert.equal(registerRepo(store, url, 'one'), false);
  dropRepo(store, url);
  assert.deepEqual(store.repos(), { baseUrl: null, repos: [] });
  // Another chat's clone, which registered nothing, comes after that of the one that did has failed.
  keepRepo(store, { url, path: 'one' });
  keepRepo(store, { url, path: 'one' });
  assert.deepEqual(store.repos(), baseRepo(url, 'one'));
});

test('when the base repository fails to clone, the next one becomes the base', () => {
  const store = storedSession();
  const one = 'https://github.com/octo/one';
  const two = 'https://github.com/octo/two';

  // Two clones asked for at once, the first of which fails.
  registerRepo(store, one, 'one');
  registerRepo(store, two, 'two');
  dropRepo(store, one);
  keepRepo(store, { url: two, path: 'two' });
  assert.deepEqual(store.repos(), baseRepo(two, 'two'));
});

test('clone scripts quote every value and parse as valid shell', () => {
  const script = cloneScript({
    url: 'https://gitlab.com/g/it',
    path: "it's",
    branch: 'feature/x',
    identity: { login: 'o', name: "O'Brien $(touch pwned)", email: 'o@example.com' },
  });

  assert.match(script, /git clone --branch 'feature\/x' -- 'https:\/\/gitlab.com\/g\/it' "\$staging"/);
  execFileSync('bash', ['-n'], { input: script });
});

test('a clone that is killed leaves no checkout, so the next one starts over', async () => {
  const home = await mkdtemp(join(tmpdir(), 'clone-killed-'));
  const script = (url: string) => ['-c', cloneScript({ url, path: 'repo' })];

  try {
    const env = { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: 'ext:file' };
    // A server that takes the connection and never answers.
    const clone = spawn('bash', script('ext::sleep 60'), { cwd: home, env, detached: true, stdio: 'ignore' });
    const exited = once(clone, 'exit');
    await waitFor(() => readdirSync(home).some((name) => existsSync(join(home, name, '.git'))), Boolean);
    assert.equal(existsSync(join(home, 'repo')), false);
    process.kill(-(clone.pid ?? 0), 'SIGKILL');
    await exited;
    assert.equal(existsSync(join(home, 'repo')), false);

    execFileSync('git', ['init', '-q', 'up'], { cwd: home });
    execFileSync('bash', script(join(home, 'up')), { cwd: home, env, stdio: 'ignore' });
    assert.equal(existsSync(join(home, 'repo', '.git')), true);

    // A subagent's clone of a repository that has no commit at its server gets the subagent's branch all the same.
    const start = { commit: 'a'.repeat(40), branch: 'subagent/look' };
    const again = cloneScript({ url: join(home, 'up'), path: 'again', start });
    assert.match(execFileSync('bash', ['-c', again], { cwd: home, env }).toString(), /isn't at GitHub/);
    const branch = execFileSync('git', ['-C', 'again', 'branch', '--show-current'], { cwd: home });
    assert.equal(branch.toString(), 'subagent/look\n');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('commits are authored by the bot and credit the signed-in account on every kind of commit', async () => {
  const home = await mkdtemp(join(tmpdir(), 'clone-identity-'));
  const env = { ...process.env, HOME: home };
  const run = (command: string) => execFileSync('bash', ['-c', command], { cwd: home, env, encoding: 'utf8' });

  try {
    run(
      'git init -q --initial-branch=main up && git -C up -c user.name=a -c user.email=a@b commit -q --allow-empty -m start',
    );
    run(
      cloneScript({
        url: join(home, 'up'),
        path: 'repo',
        identity: { login: 'o', name: "O'Brien $(touch pwned)", email: '1+o@users.noreply.github.com' },
      }),
    );

    const credit = "Co-authored-by: O'Brien $(touch pwned) <1+o@users.noreply.github.com>";

    run('git -C repo commit -q --allow-empty -m one');
    assert.equal(
      run('git -C repo log -1 --format=%an%n%ae%n%cn'),
      'cloud-swe[bot]\n332717987+cloud-swe[bot]@users.noreply.github.com\ncloud-swe[bot]\n',
    );
    assert.equal(run('git -C repo log -1 --format=%B').trim(), `one\n\n${credit}`);

    // Skipping hooks doesn't drop it, and amending doesn't repeat it.
    run(
      'git -C repo commit -q --allow-empty --no-verify -m two && git -C repo commit -q --amend --allow-empty --no-edit',
    );
    assert.equal(run('git -C repo log -1 --format=%B').trim(), `two\n\n${credit}`);
    assert.equal(run('ls -a').includes('pwned'), false);

    // A repo that moves core.hooksPath, as husky does, keeps the credit through the config-defined hook (Git 2.54+).
    // Always verify the configured hook event and command work under a moved hooksPath, even on older container Git.
    run('mkdir -p repo/.husky/_ && git -C repo config core.hooksPath .husky/_');
    assert.equal(run('git -C repo config hook.cloud-swe-co-author.event').trim(), 'prepare-commit-msg');
    const hookCommand = run('git -C repo config hook.cloud-swe-co-author.command').trim();
    run(`printf 'husky-msg\\n' > repo/msg.txt && (cd repo && sh -c '${hookCommand} msg.txt')`);
    assert.equal(run('cat repo/msg.txt').trim(), `husky-msg\n\n${credit}`);

    const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(run('git --version')) ?? []).slice(1).map(Number);

    if (major > 2 || (major === 2 && minor >= 54)) {
      run('git -C repo commit -q --allow-empty -m husky');
      assert.equal(run('git -C repo log -1 --format=%B').trim(), `husky\n\n${credit}`);
    }

    // Without a sign-in the bot is still the author, and nobody is credited. A missing parent directory is created.
    run(
      `${cloneScript({ url: join(home, 'up'), path: 'repos/bare' })}\ngit -C repos/bare commit -q --allow-empty -m three`,
    );
    assert.equal(run('git -C repos/bare log -1 --format=%an%n%B').trim(), 'cloud-swe[bot]\nthree');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('a clone has its settings when it appears, and one that is there gets them once its lock is free', async () => {
  const home = await mkdtemp(join(tmpdir(), 'clone-lock-'));
  const env = { ...process.env, HOME: home };
  const run = (command: string) => execFileSync('bash', ['-c', command], { cwd: home, env, encoding: 'utf8' });
  const identity = { login: 'o', name: 'Octo', email: 'o@example.com' };
  const script = cloneScript({ url: join(home, 'up'), path: 'repo', identity });
  const lock = 'repo/.git/config.lock';

  const complete = () => {
    run('git -C repo commit -q --allow-empty -m one');
    assert.equal(
      run('git -C repo log -1 --format=%an%n%B').trim(),
      'cloud-swe[bot]\none\n\nCo-authored-by: Octo <o@example.com>',
    );
    assert.equal(run('git -C repo config hook.cloud-swe-co-author.event').trim(), 'prepare-commit-msg');
    assert.match(run('git -C repo config hook.cloud-swe-co-author.command'), /git-common-dir/);
  };

  try {
    run('git init -q up');
    // Somebody writes its settings from the moment it is there, for longer than anyone waits.
    run(`mv() { command mv "$@" && touch ${lock}; }\n${script}`);
    complete();

    // The clone is there, without them, and somebody writes its settings for a moment.
    run(`rm -r ${lock} repo && git clone -q up repo`);
    run(`touch ${lock}; (sleep 0.5; rm ${lock}) >/dev/null 2>&1 & ${script}`);
    complete();
    assert.deepEqual(readdirSync(home).toSorted(), ['repo', 'up']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('the sandbox-replaced notice fits its stored limit however many repositories there are', () => {
  const notice = sandboxReplacedNotice(
    Array.from({ length: 50 }, (_, index) => `https://github.com/o/${index}`.padEnd(120)),
  );

  assert.ok(notice.length <= 4000);
  assert.match(notice, /and \d+ more/);
});
