/**
 * Path: server/test/sandbox-sync.test.ts
 * Used by: bun run test.
 * Purpose: syncSandbox without a sandbox: parallel syncs apply a change once, an unchanged environment makes no calls, a failed apply warns and is tried again, a deleted secret stops being sent, and the GitHub token is renewed before it expires, asked for again under another account, and never waited for.
 */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { otherAccountNote, resyncSandbox, syncSandbox } from '../src/sandbox/sync.ts';
import type { HostHeaders } from '../src/workspaces/provider.ts';
import { fakeSession, memoryStorage } from './fakes.ts';

const ROOT = '/workspace/00000000-0000-4000-8000-000000000000';
const HOUR = 3_600_000;
const SECRET_HEADERS: HostHeaders = { 'api.example.test': { Authorization: 'Bearer real' } };

const basic = (token: string) => ({ Authorization: `Basic ${btoa(`x-access-token:${token}`)}` });

/** Long enough for whatever isn't waiting on a promise a test holds. */
async function turns(count: number) {
  for (let turn = 0; turn < count; turn++) await setImmediate();
}

type World = {
  variables: { FOO?: string; GH_TOKEN?: string };
  /** Changes with the network secrets, which are `headers`. */
  revision: string;
  headers: HostHeaders;
  /** The accounts the App is installed on, or 'down' while GitHub can't be asked. */
  installed: string[] | 'down';
  paused: boolean;
  failing: boolean;
  fileFails: boolean;
  /** What asking GitHub waits for. */
  github: Promise<void>;
};

/** A session whose Credentials and Catalog are the plain fields of `world`, and whose sandbox records what it is sent. */
function syncRig(t: TestContext, { app = true, base = 'octo' }: { app?: boolean; base?: string } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const session = fakeSession();
  const workspace = { id: session.workspace.id, sessionId: session.id, provider: 'docker', sandboxId: 'test' };

  const world: World = {
    variables: { FOO: 'first' },
    revision: 'one',
    headers: SECRET_HEADERS,
    installed: ['octo'],
    paused: false,
    failing: false,
    fileFails: false,
    github: Promise.resolve(),
  };

  const files: string[] = [];
  const headers: HostHeaders[] = [];
  const warnings: string[] = [];
  let minted = 0;
  let calls = 0;
  let token: { account: string; token: string; expiresAt: number } | undefined;

  const credentials = {
    sandboxView: async () => ({ variables: world.variables, placeholders: { KEY: 'ph' }, revision: world.revision }),
    networkHeaders: async () => world.headers,
    githubAccess: async (owner: string | null) => {
      await world.github;

      if (world.installed === 'down') throw new Error('GitHub is down');
      const account = world.installed.find((login) => login === owner) ?? world.installed[0];

      if (!account) return null;

      // As the Credentials cache does, one token serves until 15 minutes before it expires.
      if (token?.account !== account || token.expiresAt - Date.now() <= HOUR / 4)
        token = { account, token: `token-${++minted}`, expiresAt: Date.now() + HOUR };

      return token;
    },
  };

  const host = {
    env: {
      WORKSPACE_BACKEND: 'docker',
      DOCKER_SANDBOX_URL: 'http://sandbox.test',
      DOCKER_SANDBOX_TOKEN: 'dummy-test-token',
      ...(app && { GITHUB_APP_CLIENT_ID: 'id', GITHUB_APP_PRIVATE_KEY: 'key' }),
      CREDENTIALS: { idFromName: () => 'personal', get: () => credentials },
      CATALOG: {
        idFromName: () => 'account',
        get: () => ({
          workspaceState: async () => (world.paused ? 'stopped' : 'running'),
          workspaceBinding: async () => {
            if (world.paused) throw new Error('The session workspace is stopped');

            return workspace;
          },
        }),
      },
    },
    storage: memoryStorage(
      new Map<string, unknown>([
        ['session', session],
        ['repos', [{ url: `https://github.com/${base}/hello`, path: 'hello', base: true }]],
      ]),
    ),
  };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls++;

    if (path.endsWith('/headers')) {
      if (world.failing) return new Response('down', { status: 503 });
      headers.push(body.headers);

      return Response.json({ written: true });
    }

    if (path.endsWith('/file')) {
      if (world.fileFails) return new Response('down', { status: 503 });
      files.push(body.content);

      return Response.json({ written: true });
    }

    if (path.endsWith('/exec')) return Response.json({ exitCode: world.failing ? 1 : 0, stdout: '' });

    return Response.json({ name: '.', path: ROOT, kind: 'directory', size: 0, mtimeMs: 0 });
  });

  const api = { diagnostic: ({ code }: { code: string }) => void warnings.push(code) };

  return {
    world,
    files,
    headers,
    warnings,
    calls: () => calls,
    wait: (ms: number) => t.mock.timers.tick(ms),
    // SAFETY: sync.ts uses only the host, workspace and API members above, and validates its stored records itself.
    sync: (id: string = workspace.id) => syncSandbox(host as never, { ...workspace, id } as never, api as never),
    // SAFETY: as for sync.
    resync: () => resyncSandbox(host as never),
    note: (url: string) => otherAccountNote(host.storage, url),
  };
}

test('parallel syncs apply one change once, an unchanged one makes no call, and a failed one warns and is tried again', async (t) => {
  const rig = syncRig(t);
  const paths = await Promise.all(Array.from({ length: 10 }, () => rig.sync()));
  assert.ok(paths.every((path) => path === `${ROOT}/.cloud-swe/env.json`));
  assert.deepEqual(rig.files, ['{"FOO":"first","GH_TOKEN":"cloudswe_ph_GH_TOKEN","KEY":"ph"}']);
  assert.deepEqual(rig.headers, [
    { 'github.com': basic('token-1'), '*.github.com': basic('token-1'), ...SECRET_HEADERS },
  ]);

  const quiet = rig.calls();
  await rig.sync();
  await rig.resync();
  assert.equal(rig.calls(), quiet);

  Object.assign(rig.world, { variables: { FOO: 'second' }, revision: 'two', failing: true });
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
  assert.match((await rig.note('https://github.com/company/hello')) ?? '', /acts on GitHub for octo, .* on company/);
  assert.equal(await rig.note('https://github.com/octo/hello'), undefined);
  assert.equal(await rig.note('https://gitlab.com/company/hello'), undefined);

  rig.world.installed = ['octo', 'company'];
  rig.wait(59_000);
  await rig.sync();
  assert.equal(rig.headers.length, 1);
  rig.wait(2000);
  await rig.sync();
  assert.deepEqual(rig.headers.at(-1)?.['github.com'], basic('token-2'));
  assert.equal(await rig.note('https://github.com/company/hello'), undefined);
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

test('a deleted secret stops being sent with no command starting, with the App or without', async (t) => {
  for (const app of [true, false])
    await t.test(app ? 'App' : 'no App', async (t) => {
      const rig = syncRig(t, { app });
      await rig.sync();
      Object.assign(rig.world, { revision: 'two', headers: {} });
      await rig.resync();
      assert.equal(rig.headers.length, 2);
      assert.equal(rig.headers[1]?.['api.example.test'], undefined);
    });
});

test('a sync that fails halfway ends before the next starts, so an older key never lands last', async (t) => {
  const rig = syncRig(t);
  const release = Promise.withResolvers<void>();
  // The env file fails at once, while the first sync's headers still wait for GitHub.
  Object.assign(rig.world, { fileFails: true, github: release.promise });
  const first = rig.sync();
  await turns(50);
  Object.assign(rig.world, {
    fileFails: false,
    github: Promise.resolve(),
    revision: 'two',
    headers: { 'api.example.test': { 'x-key': 'new' } },
  });
  const second = rig.sync();
  await turns(50);
  release.resolve();
  await Promise.all([first, second]);
  await turns(50);
  assert.deepEqual(rig.headers.at(-1)?.['api.example.test'], { 'x-key': 'new' });
});

test("a GitHub token of the user's own is left alone on the API, and without an App there is nothing to add", async (t) => {
  await t.test('own token', async (t) => {
    const rig = syncRig(t);
    rig.world.variables = { GH_TOKEN: 'mine' };
    await rig.sync();
    assert.deepEqual(rig.files, ['{"GH_TOKEN":"mine","KEY":"ph"}']);
    assert.deepEqual(rig.headers, [{ 'github.com': basic('token-1'), ...SECRET_HEADERS }]);
  });

  await t.test('no App', async (t) => {
    const rig = syncRig(t, { app: false });
    await rig.sync();
    assert.deepEqual(rig.files, ['{"FOO":"first","KEY":"ph"}']);
    assert.deepEqual(rig.headers, [SECRET_HEADERS]);
  });
});
