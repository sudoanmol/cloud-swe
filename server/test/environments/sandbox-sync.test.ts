import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  deleteNetworkSecret,
  putEnvironment,
  setNetworkSecret,
  setVariable,
} from '../../src/environments/environments.ts';
import { forgetEnvFile, otherAccountNote, pushKeys, resyncSandbox, syncSandbox } from '../../src/environments/sync.ts';
import { openSandbox } from '../../src/sandboxes/index.ts';
import type { HostHeaders } from '../../src/sandboxes/provider.ts';
import { baseRepo, storedSession } from '../support/fakes.ts';

const ROOT = '/workspace/00000000-0000-4000-8000-000000000000';
const HOUR = 3_600_000;
const SECRET_HEADERS: HostHeaders = { 'api.example.test': { Authorization: 'Bearer real' } };

const basic = (token: string) => ({ Authorization: `Basic ${btoa(`x-access-token:${token}`)}` });

/** Long enough for whatever isn't waiting on a promise a test holds. */
async function turns(count: number) {
  for (let turn = 0; turn < count; turn++) await setImmediate();
}

type World = {
  /** The accounts the App is installed on, or 'down' while GitHub can't be asked. */
  installed: string[] | 'down';
  paused: boolean;
  failing: boolean;
  fileFails: boolean;
  /** What it is sent arrives, but its answer doesn't. */
  unheard: boolean;
  /** Its headers are gone, until it is sent some. */
  lost: boolean;
  /** What asking GitHub waits for. */
  github: Promise<void>;
};

/** A session whose environment, GitHub access and sandbox state follow `world`, and whose sandbox records what it is sent. */
function syncRig(t: TestContext, { base = 'octo', variable = 'FOO' }: { base?: string; variable?: string } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 29) });
  const store = storedSession();
  const workspace = { id: store.requireSession().workspace.id, sessionId: store.id };
  store.saveRepos(baseRepo(`https://github.com/${base}/hello`, 'hello'));

  /** Edits the environment: its one variable and its one network secret. */
  const edit = (value: string, key = 'real') => {
    t.mock.timers.tick(1);
    setVariable(store.db, 'dev', variable, value, { kind: 'client' });
    setNetworkSecret(store.db, 'dev', 'KEY', {
      value: key,
      hosts: ['api.example.test'],
      header: 'Authorization',
      format: 'Bearer {key}',
    });
  };

  const deleteSecret = () => {
    t.mock.timers.tick(1);
    deleteNetworkSecret(store.db, 'dev', 'KEY');
  };

  putEnvironment(store.db, 'dev');
  edit('first');
  store.db.sql.query('INSERT INTO workspaces (id, record) VALUES (?, ?)').run(
    workspace.id,
    JSON.stringify({
      ...workspace,
      provider: 'docker',
      sandboxId: 'test',
      state: 'running',
      lastActiveAt: '2026-01-01T00:00:00.000Z',
    }),
  );

  const world: World = {
    installed: ['octo'],
    paused: false,
    failing: false,
    fileFails: false,
    unheard: false,
    lost: false,
    github: Promise.resolve(),
  };

  const files: string[] = [];
  const headers: HostHeaders[] = [];
  const warnings: string[] = [];
  let minted = 0;
  let calls = 0;
  const tokens = new Map<string, { account: string; token: string; expiresAt: number }>();

  const credentials = {
    githubAccess: async (owner: string | null) => {
      await world.github;

      if (world.installed === 'down') throw new Error('GitHub is down');
      const account = world.installed.find((login) => login === owner) ?? world.installed[0];

      if (!account) return null;

      // As the Credentials cache does, one token serves until 15 minutes before it expires.
      const known = tokens.get(account);

      // oxlint-disable-next-line tests/no-wall-clock -- fake token minter mirrors live server expiry check.
      if (known && known.expiresAt - Date.now() > HOUR / 4) return known;
      // oxlint-disable-next-line tests/no-wall-clock -- mints token expiry relative to the live server's clock.
      const token = { account, token: `token-${++minted}`, expiresAt: Date.now() + HOUR };
      tokens.set(account, token);

      return token;
    },
  };

  const env = {
    WORKSPACE_BACKEND: 'docker',
    DOCKER_SANDBOX_URL: 'http://sandbox.test',
    DOCKER_SANDBOX_TOKEN: 'dummy-test-token',
  } as const;

  const sandbox = openSandbox(env, { id: workspace.id, provider: 'docker', sandboxId: 'test' });

  const host = {
    env,
    store,
    credentials,
    workspaces: {
      binding: async () => {
        if (world.paused) throw new Error('The session workspace is stopped');

        return sandbox;
      },
    },
  };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls++;

    if (path.endsWith('/headers')) {
      if (world.failing) return new Response('down', { status: 503 });
      headers.push(body.headers);
      world.lost = false;
      if (world.unheard) return new Response('from a proxy', { status: 502 });

      return Response.json({ written: true });
    }

    if (path.endsWith('/file')) {
      if (world.fileFails) return new Response('down', { status: 503 });
      files.push(body.content.replace(/cloudswe_ph_KEY_[0-9a-f]+/, 'ph'));

      return Response.json({ written: true });
    }

    if (path.endsWith('/exec') && world.unheard) return new Response('from a proxy', { status: 502 });
    if (path.endsWith('/exec')) return Response.json({ exitCode: world.failing ? 1 : 0, stdout: '' });

    return Response.json({ name: '.', path: ROOT, kind: 'directory', size: 0, mtimeMs: 0 });
  });

  return {
    world,
    edit,
    deleteSecret,
    files,
    headers,
    warnings,
    calls: () => calls,
    wait: (ms: number) => t.mock.timers.tick(ms),
    // SAFETY: the sync uses only the host members above.
    sync: (id: string = workspace.id) =>
      syncSandbox(
        host as never,
        { ...sandbox, id, hasHeaders: () => !world.lost },
        ({ code }) => void warnings.push(code ?? ''),
      ),
    // SAFETY: as for sync.
    resync: () => resyncSandbox(host as never),
    // SAFETY: as for sync.
    push: () => pushKeys(host as never),
    /** As before each start of the sandbox. */
    starts: () => forgetEnvFile(store),
    note: (url: string) => otherAccountNote(store, url),
  };
}

test('parallel syncs apply one change once, an unchanged one makes no call, and a failed one warns and is tried again', async (t) => {
  const rig = syncRig(t);
  const paths = await Promise.all(Array.from({ length: 10 }, () => rig.sync()));
  assert.ok(paths.every((path) => path === `${ROOT}/.cloud-swe/env.json`));
  assert.deepEqual(rig.files, ['{"FOO":"first","GH_TOKEN":"cloudswe_ph_GH_TOKEN","KEY":"ph"}']);
  assert.deepEqual(rig.headers, [
    {
      'github.com': basic('token-1'),
      'api.github.com': basic('token-1'),
      'uploads.github.com': basic('token-1'),
      ...SECRET_HEADERS,
    },
  ]);

  const quiet = rig.calls();
  await rig.sync();
  await rig.resync();
  assert.equal(rig.calls(), quiet);

  rig.edit('second');
  rig.world.failing = true;
  assert.equal(await rig.sync(), paths[0], 'the command still gets the file it had');
  assert.deepEqual(rig.warnings, ['environment_stale']);
  rig.world.failing = false;
  await rig.sync();
  assert.equal(rig.files.length, 3);
  assert.equal(rig.headers.length, 2);

  // A replaced sandbox has nothing yet.
  await rig.sync(crypto.randomUUID());
  assert.equal(rig.headers.length, 3);
});

test('a GitHub token is replaced before it expires, also with no command running and after a pause', async (t) => {
  const rig = syncRig(t);
  await rig.sync();
  rig.wait(HOUR * 0.74);
  await rig.resync();
  assert.equal(rig.headers.length, 1, 'nothing is due yet');

  rig.wait(HOUR * 0.02);
  await rig.resync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-2'));
  assert.deepEqual(rig.headers.at(-1)?.['api.example.test'], SECRET_HEADERS['api.example.test']);

  // Paused past the expiry: it can't be reached, and gets a live token as soon as it can.
  rig.world.paused = true;
  rig.wait(HOUR * 2);
  await rig.resync();
  assert.equal(rig.headers.length, 2);
  rig.world.paused = false;
  await rig.resync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-3'));
  assert.equal(rig.files.length, 1, 'the env file never changed');
});

test('the session acts for the base repository owner, or for another account until the App is installed there', async (t) => {
  const rig = syncRig(t, { base: 'company' });
  await rig.sync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-1'));
  assert.match(rig.note('https://github.com/company/hello') ?? '', /acts on GitHub for octo, .* on company/);
  assert.equal(rig.note('https://github.com/octo/hello'), undefined);
  assert.equal(rig.note('https://gitlab.com/company/hello'), undefined);

  rig.world.installed = ['octo', 'company'];
  rig.wait(59_000);
  await rig.sync();
  assert.equal(rig.headers.length, 1);
  rig.wait(2000);
  await rig.sync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-2'));
  assert.equal(rig.note('https://github.com/company/hello'), undefined);
});

test('network secrets go in while GitHub is down, and the token follows once it is back', async (t) => {
  const rig = syncRig(t);
  rig.world.installed = 'down';
  await rig.sync();
  assert.deepEqual(rig.headers, [SECRET_HEADERS]);
  assert.deepEqual(rig.warnings, ['github_unavailable']);

  // Also with no command starting: a long-running one still needs its token.
  rig.world.installed = ['octo'];
  await rig.resync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-1'));
});

test('a deleted secret stops being sent with no command starting', async (t) => {
  const rig = syncRig(t);
  await rig.sync();
  rig.deleteSecret();
  await rig.resync();
  assert.equal(rig.headers.length, 2);
  assert.equal(rig.headers[1]?.['api.example.test'], undefined);
});

test('a sync that fails halfway ends before the next starts, so an older key never lands last', async (t) => {
  const rig = syncRig(t);
  const release = Promise.withResolvers<void>();
  // The env file fails at once, while the first sync's headers still wait for GitHub.
  Object.assign(rig.world, { fileFails: true, github: release.promise });
  const first = rig.sync();
  await turns(50);
  rig.edit('first', 'new');
  Object.assign(rig.world, { fileFails: false, github: Promise.resolve() });
  const second = rig.sync();
  await turns(50);
  release.resolve();
  await Promise.all([first, second]);
  await turns(50);
  assert.deepEqual(rig.headers.at(-1)?.['api.example.test'], { Authorization: 'Bearer new' });
});

for (const how of ['sync', 'push'] as const)
  test(`a change that arrived unheard by a ${how} is undone when it is taken back`, async (t) => {
    const rig = syncRig(t);
    rig.deleteSecret();
    await rig.sync();
    const [before] = rig.files;
    rig.edit('second');
    rig.world.unheard = true;
    await rig[how]();
    assert.deepEqual(rig.headers.at(-1)?.['api.example.test'], SECRET_HEADERS['api.example.test'], 'it arrived');
    rig.world.unheard = false;
    // All is as it was before the change, and as it was last heard of.
    rig.edit('first');
    rig.deleteSecret();
    await rig[how]();
    assert.equal(rig.headers.at(-1)?.['api.example.test'], undefined);
    if (how === 'sync') assert.equal(rig.files.at(-1), before);
    if (how === 'sync') assert.equal(rig.files.length, 3);
  });

test('a key that was added during a sync and deleted right after it is not left in force', async (t) => {
  const rig = syncRig(t);
  rig.deleteSecret();
  await rig.sync();
  const github = Promise.withResolvers<void>();
  // The GitHub token is due, and nothing else.
  rig.wait(HOUR * 0.76);
  rig.world.github = github.promise;
  const synced = rig.sync();
  await turns(50);
  rig.edit('first');
  github.resolve();
  await synced;
  rig.deleteSecret();
  await rig.sync();
  assert.equal(rig.headers.at(-1)?.['api.example.test'], undefined);
});

test('a push to a sandbox that is replaced meanwhile says nothing of the new one', async (t) => {
  const rig = syncRig(t);
  await rig.sync();
  const github = Promise.withResolvers<void>();
  rig.deleteSecret();
  rig.world.github = github.promise;
  const pushed = rig.push();
  await turns(50);
  rig.world.github = Promise.resolve();
  rig.edit('first');
  const replacement = crypto.randomUUID();
  await rig.sync(replacement);
  assert.deepEqual(rig.headers.at(-1)?.['api.example.test'], SECRET_HEADERS['api.example.test']);
  github.resolve();
  await pushed;
  const sent = rig.headers.length;
  rig.deleteSecret();
  await rig.sync(replacement);
  assert.equal(rig.headers.length, sent + 1);
  assert.equal(rig.headers.at(-1)?.['api.example.test'], undefined);
});

test("another account's token that arrived unheard is replaced when the first account is back", async (t) => {
  const rig = syncRig(t, { base: 'company' });
  await rig.sync();
  rig.world.installed = ['octo', 'company'];
  rig.wait(61_000);
  rig.world.unheard = true;
  await rig.sync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-2'), 'it arrived');
  rig.world.unheard = false;
  rig.world.installed = ['octo'];
  await rig.sync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-1'));
});

test('lost headers are sent again once', async (t) => {
  const rig = syncRig(t);
  await rig.sync();
  rig.world.lost = true;
  await rig.sync();
  assert.deepEqual(rig.headers[1], rig.headers[0]);
  const quiet = rig.calls();
  await rig.sync();
  assert.equal(rig.calls(), quiet);
});

test('a command gets its variables again when its sandbox is started during its sync', async (t) => {
  const rig = syncRig(t);
  await rig.sync();
  const github = Promise.withResolvers<void>();
  // The GitHub token is due, and nothing else.
  rig.wait(HOUR * 0.76);
  rig.world.github = github.promise;
  const synced = rig.sync();
  await turns(50);
  rig.starts();
  github.resolve();
  await synced;
  assert.equal(rig.files.length, 2);
  const quiet = rig.calls();
  await rig.sync();
  assert.equal(rig.calls(), quiet);
});

test("a GitHub token of the user's own is left alone on the API", async (t) => {
  const rig = syncRig(t, { variable: 'GH_TOKEN' });
  await rig.sync();
  assert.deepEqual(rig.files, ['{"GH_TOKEN":"first","KEY":"ph"}']);
  assert.deepEqual(rig.headers, [{ 'github.com': basic('token-1'), ...SECRET_HEADERS }]);
});
