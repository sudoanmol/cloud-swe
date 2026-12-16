/**
 * Path: server/test/git-access.test.ts
 * Used by: pnpm test.
 * Purpose: Capability tokens and their rotation (two at once, a failed config write, a restart in between), the repo inventory, the sandbox git config, clone scripts and commit identity, without a running Worker.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock, type TestContext } from 'node:test';

import { StoredSession } from '@cloud-swe/protocol/storage';

import {
  confirmToken,
  ensureGitAccess,
  gitConfig,
  refreshGitAccessIfNeeded,
  stageToken,
  tokenExpiring,
  tokenValid,
} from '../src/git/access.ts';
import { cloneScript } from '../src/git/clone.ts';
import { readRepos, registerRepo, setBaseRepo, unregisterRepo } from '../src/git/repos.ts';
import { deterministicUuid, randomToken as newToken } from '../src/ids.ts';
import { sandboxReplacedNotice } from '../src/sessions/notice.ts';
import { fakeSession, memoryStorage } from './fakes.ts';

const session = crypto.randomUUID();

type Storage = ReturnType<typeof memoryStorage>;

/** A rotation that finished: the token is stored, and its config write is known to have landed. */
async function storeToken(storage: Storage, workspace: string, token: string) {
  await stageToken(storage, workspace, token);
  await confirmToken(storage, workspace, token);
}

/**
 * A host whose sandbox calls go to the `fetch` a test stubs, with one registered repository. With `rows`, it is the
 * same session after a restart: what was stored, and nothing that was in memory.
 */
async function accessRig(rows?: Map<string, unknown>) {
  const stored = rows ? StoredSession.parse(rows.get('session')) : fakeSession();
  const workspace = { id: stored.workspace.id, sessionId: stored.id, provider: 'docker', sandboxId: 'test' };
  const storage = memoryStorage(rows ?? new Map<string, unknown>([['session', stored]]));

  if (!rows) await registerRepo(storage, 'https://github.com/octo/one', 'one');

  const host = {
    env: {
      WORKSPACE_BACKEND: 'docker',
      DOCKER_SANDBOX_URL: 'http://sandbox.test',
      DOCKER_SANDBOX_TOKEN: 'dummy-test-token',
      PUBLIC_URL: 'https://worker.test',
      CATALOG: { idFromName: () => 'account', get: () => ({ workspaceBinding: async () => workspace }) },
    },
    storage,
  };

  return {
    storage,
    workspace: workspace.id,
    // SAFETY: Git access uses the env and storage members above only, and validates its stored records itself.
    ensure: () => ensureGitAccess(host as never, workspace as never, '/workspace'),
    // SAFETY: as for ensure.
    refresh: () => refreshGitAccessIfNeeded(host as never),
  };
}

/** Answers the sandbox's file calls: no config file to read, a root that exists, and `write` for each config write. */
function stubSandbox(t: TestContext, write: (token: string) => Promise<Response> | Response) {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith('/info'))
      return Response.json({ path: '/workspace', name: 'workspace', kind: 'directory', size: 0, mtimeMs: 0 });

    if (init?.method !== 'PUT' && init?.method !== 'POST') return new Response(null, { status: 404 });

    return write(/Bearer ([A-Za-z0-9_-]+)/.exec(String(init.body))?.[1] ?? '');
  });
}

const written = () => Response.json({ written: true });

test('capability tokens are hashed, expire after an hour and survive many rotations, up to a bound', async () => {
  const storage = memoryStorage();
  const workspace = crypto.randomUUID();
  const first = newToken();
  await storeToken(storage, workspace, first);

  assert.equal(await tokenValid(storage, workspace, first), true);
  assert.equal(await tokenValid(storage, workspace, newToken()), false);
  assert.equal(JSON.stringify(await storage.get('gitAccess')).includes(first), false);

  const second = newToken();
  await storeToken(storage, workspace, second);
  assert.equal(await tokenValid(storage, workspace, first), true, 'a running Git command keeps working');
  assert.equal(await tokenValid(storage, workspace, second), true);
  assert.equal(await tokenExpiring(storage, workspace), false);

  const third = newToken();
  await storeToken(storage, workspace, third);
  assert.equal(await tokenValid(storage, workspace, first), true, 'a clone can outlive several rotations');

  const later = [];

  for (let rotation = 0; rotation < 20; rotation++) {
    later.push(newToken());
    await storeToken(storage, workspace, later[rotation] ?? '');
  }

  assert.equal(await tokenValid(storage, workspace, first), false, 'only the newest 16 are kept');
  assert.equal(await tokenValid(storage, workspace, later[3] ?? ''), false);
  assert.equal(await tokenValid(storage, workspace, later[4] ?? ''), true);
  assert.equal(await tokenValid(storage, workspace, later[19] ?? ''), true);

  const now = Date.now();
  mock.method(Date, 'now', () => now + 45 * 60 * 1000);
  assert.equal(await tokenExpiring(storage, workspace), true);
  mock.restoreAll();
  mock.method(Date, 'now', () => now + 59 * 60 * 1000);
  assert.equal(await tokenValid(storage, workspace, later[4] ?? ''), true, 'still-retained token works before expiry');
  assert.equal(await tokenValid(storage, workspace, later[19] ?? ''), true);
  mock.restoreAll();
  mock.method(Date, 'now', () => now + 61 * 60 * 1000);
  assert.equal(
    await tokenValid(storage, workspace, later[4] ?? ''),
    false,
    'still-retained token is refused once expired',
  );
  assert.equal(await tokenValid(storage, workspace, later[19] ?? ''), false);
  mock.restoreAll();
});

test('a Git token works only for the sandbox it was written into', async () => {
  const storage = memoryStorage();
  const [replaced, current] = [crypto.randomUUID(), crypto.randomUUID()];
  const copied = newToken();
  await storeToken(storage, replaced, copied);

  assert.equal(await tokenValid(storage, replaced, copied), true);
  assert.equal(
    await tokenValid(storage, current, copied),
    false,
    'a token copied out of a replaced sandbox is refused',
  );
  assert.equal(await tokenExpiring(storage, current), true, 'the new sandbox needs a token of its own');

  const own = newToken();
  await storeToken(storage, current, own);
  assert.equal(await tokenValid(storage, current, own), true);
  assert.equal(await tokenValid(storage, current, copied), false, "the replaced sandbox's tokens are dropped");
  assert.equal(await tokenExpiring(storage, current), false);
});

test("a token is valid as soon as it is stored, and the sandbox's own only once its config write is confirmed", async () => {
  const storage = memoryStorage();
  const workspace = crypto.randomUUID();
  const token = newToken();
  await stageToken(storage, workspace, token);

  assert.equal(await tokenValid(storage, workspace, token), true, 'a Git command may already hold it');
  assert.equal(await tokenExpiring(storage, workspace), true, 'an unconfirmed write must be tried again');

  await confirmToken(storage, workspace, token);
  assert.equal(await tokenExpiring(storage, workspace), false);
});

test('a stored row that cannot be read counts as no access and is replaced', async () => {
  const storage = memoryStorage();
  const workspace = crypto.randomUUID();
  // The shape before tokens were bound to a sandbox.
  await storage.put('gitAccess', { tokens: [{ hash: '0'.repeat(64), expiresAt: Date.now() + 60_000 }] });

  assert.equal(await tokenExpiring(storage, workspace), true);
  assert.equal(await tokenValid(storage, workspace, newToken()), false);

  const token = newToken();
  await storeToken(storage, workspace, token);
  assert.equal(await tokenValid(storage, workspace, token), true);
});

test('of two rotations at once, the one whose config write fails takes back only its own token', async (t) => {
  const rig = await accessRig();
  const tokens: string[] = [];

  // The first write lands and the second fails, so the sandbox's config holds the first token.
  stubSandbox(t, (token) => {
    tokens.push(token);

    return tokens.length === 1 ? written() : new Response(null, { status: 503 });
  });

  const results = await Promise.allSettled([rig.ensure(), rig.ensure()]);

  assert.deepEqual(results.map((result) => result.status).toSorted(), ['fulfilled', 'rejected']);
  assert.equal(tokens.length, 2);
  assert.equal(await tokenValid(rig.storage, rig.workspace, tokens[0] ?? ''), true, 'the installed token works');
  assert.equal(await tokenValid(rig.storage, rig.workspace, tokens[1] ?? ''), false, 'the failed one is gone');
  assert.equal(await tokenExpiring(rig.storage, rig.workspace), false);
});

test('a restart between storing a token and writing its config leaves the next refresh to write it', async (t) => {
  const rig = await accessRig();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();

  stubSandbox(t, () => {
    reached.resolve();

    return release.promise;
  });

  const interrupted = rig.refresh();
  await reached.promise;
  // What a restart finds: the token stored, its config write never answered.
  const restarted = await accessRig(structuredClone(rig.storage.rows));
  release.resolve(new Response(null, { status: 503 }));
  await interrupted;

  let writes = 0;
  t.mock.restoreAll();
  stubSandbox(t, () => {
    writes++;

    return written();
  });

  await restarted.refresh();
  assert.equal(writes, 1, 'a stored token alone must not count as fresh');
  assert.equal(await tokenExpiring(restarted.storage, rig.workspace), false);

  await restarted.refresh();
  assert.equal(writes, 1, 'a confirmed token is fresh');
});

test('the repo inventory keeps one base and refuses clashes', async () => {
  const storage = memoryStorage();
  const one = 'https://github.com/octo/one';
  const two = 'https://github.com/octo/two';

  assert.equal(await registerRepo(storage, one, 'one'), true);
  assert.equal((await readRepos(storage))[0]?.base, true);
  assert.equal(await registerRepo(storage, one, 'one'), false);
  await assert.rejects(registerRepo(storage, one, 'elsewhere'), /already checked out/);
  await assert.rejects(registerRepo(storage, two, 'one'), /already used/);
  await registerRepo(storage, two, 'two');
  await assert.rejects(setBaseRepo(storage, 'https://github.com/octo/never'), /not registered/);
  await setBaseRepo(storage, two);
  assert.deepEqual(
    (await readRepos(storage)).map((repo) => repo.base),
    [false, true],
  );
  await unregisterRepo(storage, two);
  assert.equal((await readRepos(storage)).length, 1);
});

test('the sandbox git config holds a remote helper for the proxy and only the capability token', () => {
  const token = newToken();
  const config = gitConfig('https://worker.example', session, token);
  // Git reads the helper back as a shell alias that sends a remote's URL to this session's proxy.
  const helper = execFileSync('git', ['config', '-f', '-', '--get', 'alias.remote-cloud-swe'], { input: config });

  assert.equal(
    helper.toString(),
    `!f() { exec git remote-https "$1" "https://worker.example/git/${session}/\${2#https://}"; }; f\n`,
  );
  assert.equal(config.includes('insteadOf'), false, 'a URL rewrite would hide github.com from gh');
  assert.match(config, new RegExp(`extraHeader = Authorization: Bearer ${token}`));
});

test('clone scripts quote every value and parse as valid shell', () => {
  const script = cloneScript({
    url: 'https://gitlab.com/g/it',
    path: 'repo',
    branch: 'feature/x',
    configPath: "/home/it's/.cloud-swe/git.config",
    identity: { login: 'o', name: "O'Brien $(touch pwned)", email: 'o@example.com' },
  });

  // Another host is cloned directly; only a GitHub checkout names the proxy's remote helper.
  assert.match(script, /git clone --branch 'feature\/x' -- 'https:\/\/gitlab.com\/g\/it' "\$staging"/);
  assert.equal(script.includes('remote.origin.vcs'), false);
  execFileSync('bash', ['-n'], { input: script });

  const github = cloneScript({
    url: 'https://github.com/octo/hello',
    path: 'hello',
    configPath: '/home/user/git.config',
  });

  assert.match(github, /git clone -c remote\.origin\.vcs=cloud-swe -- 'https:\/\/github.com\/octo\/hello' "\$staging"/);
  assert.match(github, /git -C 'hello' config remote\.origin\.vcs cloud-swe/);
  execFileSync('bash', ['-n'], { input: github });
});

test("a clone script's include replaces only its own entry, never the sandbox's other includes", async () => {
  const home = await mkdtemp(join(tmpdir(), 'clone-include-'));
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const run = (command: string) => execFileSync('bash', ['-c', command], { cwd: home, env, encoding: 'utf8' });
  const configPath = join(home, 'cloud-swe', 'git.config');

  const include = cloneScript({ url: 'https://github.com/octo/hello', path: 'hello', configPath })
    .split('\n')
    .find((line) => line.includes('include.path'));

  try {
    assert.ok(include);
    run(`git config --global --add include.path ${join(home, 'team.config')}`);
    run(`${include}\n${include}`);

    assert.deepEqual(run('git config --global --get-all include.path').trim().split('\n'), [
      join(home, 'team.config'),
      configPath,
    ]);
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
        configPath: join(home, 'git.config'),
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
      `${cloneScript({ url: join(home, 'up'), path: 'repos/bare', configPath: join(home, 'git.config') })}\ngit -C repos/bare commit -q --allow-empty -m three`,
    );
    assert.equal(run('git -C repos/bare log -1 --format=%an%n%B').trim(), 'cloud-swe[bot]\nthree');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('message IDs derive deterministically from a name', async () => {
  const first = await deterministicUuid('question:call-1');

  assert.equal(first, await deterministicUuid('question:call-1'));
  assert.notEqual(first, await deterministicUuid('question:call-2'));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('the sandbox-replaced notice fits its stored limit however many repositories there are', () => {
  const notice = sandboxReplacedNotice(
    Array.from({ length: 50 }, (_, index) => `https://github.com/o/${index}`.padEnd(120)),
  );

  assert.ok(notice.length <= 4000);
  assert.match(notice, /and \d+ more/);
});
