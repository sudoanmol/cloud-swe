/**
 * Path: server/test/account.test.ts
 * Used by: pnpm test.
 * Purpose: GET /v1/account names the signed-in account from what sign-in stored, and GET /v1/repositories lists every installation's repositories newest push first, or a plain error when GitHub fails.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { Account, ListRepositoriesResponse } from '@cloud-swe/protocol/account';
import { type Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';

import { FakeGitHub } from './github-fake.ts';
import { callApi, printed } from './rig.ts';
import { runtime, type RuntimeOptions } from './runtime.ts';

/** A Worker on fresh storage, stopped and deleted when `run` ends. */
async function withWorker(options: RuntimeOptions, run: (base: URL) => Promise<void>) {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-account-'));
  const mf = runtime(storage, options);

  try {
    await run(await mf.ready);
  } finally {
    await mf.dispose();
    await rm(storage, { recursive: true, force: true });
  }
}

/** A Worker whose GitHub is `fake`. */
const onFake = (fake: FakeGitHub): RuntimeOptions => ({
  bindings: fake.appSettings,
  dev: { outboundService: { type: 'fetcher', handler: (request: WorkerRequest) => fake.handle(request) } },
});

async function refusal(response: Response) {
  return { status: response.status, error: ApiError.parse(await response.json()).error };
}

test('the account names the signed-in GitHub account, and is refused when sign-in stored no profile', async () => {
  await withWorker({}, async (base) => {
    const response = await callApi(base, '/v1/account');

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(Account.parse(await response.json()), {
      github: {
        id: '42',
        login: 'octo',
        name: 'Octo Cat',
        avatarUrl: 'https://avatars.githubusercontent.com/u/42?v=4',
      },
    });
    assert.equal((await fetch(new URL('/v1/account', base))).status, 401);
  });

  const credentialsSwitch = { outboundService: { type: 'fetcher' as const, handler: () => new WorkerResponse('up') } };

  await withWorker({ credentialsSwitch }, async (base) => {
    assert.deepEqual(await refusal(await callApi(base, '/v1/account')), {
      status: 409,
      error: {
        code: 'github_identity_missing',
        message: "The server doesn't have your GitHub profile yet. Sign out, then sign in again.",
      },
    });
  });
});

test('the repository list reads every installation and page, newest push first, each canonical URL once', async () => {
  const fake = await FakeGitHub.create();

  try {
    await fake.repo('octo', 'old', { pushedAt: '2026-01-01T00:00:00Z' });
    await fake.repo('octo', 'new', { private: true, pushedAt: '2026-12-01T00:00:00Z' });
    await fake.repo('octo', 'never-b', { pushedAt: null });
    await fake.repo('octo', 'never-a', { pushedAt: null });
    await fake.repo('octo', 'Mixed-Case', { pushedAt: '2026-03-01T00:00:00Z' });
    await fake.repo('other', 'tie', { pushedAt: '2026-06-01T00:00:00Z' });
    await fake.repo('other', 'mid', { pushedAt: '2026-06-01T00:00:00Z' });
    await fake.repo('hidden', 'secret', { pushedAt: '2026-12-11T00:00:00Z' });
    fake.notInstalled.add('hidden');
    // Every installation then needs more than one page.
    fake.repositoriesPerPage = 2;

    await withWorker(onFake(fake), async (base) => {
      const response = await callApi(base, '/v1/repositories');
      assert.equal(response.status, 200);
      const { repositories } = ListRepositoriesResponse.parse(await response.json());

      assert.deepEqual(
        repositories.map(({ name, pushedAt }) => [name, pushedAt]),
        [
          ['octo/new', '2026-12-01T00:00:00.000Z'],
          ['other/mid', '2026-06-01T00:00:00.000Z'],
          ['other/tie', '2026-06-01T00:00:00.000Z'],
          ['octo/mixed-case', '2026-03-01T00:00:00.000Z'],
          ['octo/old', '2026-01-01T00:00:00.000Z'],
          ['octo/never-a', null],
          ['octo/never-b', null],
        ],
      );

      assert.deepEqual(repositories[0], {
        url: 'https://github.com/octo/new',
        name: 'octo/new',
        private: true,
        defaultBranch: 'main',
        pushedAt: '2026-12-01T00:00:00.000Z',
      });

      assert.equal(repositories[3]?.url, 'https://github.com/octo/mixed-case');
      assert.equal(fake.count(/^GET \/installation\/repositories/), 4, 'three pages for octo, one for other');

      fake.lose.push({ pattern: /^GET \/installation\/repositories$/, used: false });
      let failed: Awaited<ReturnType<typeof refusal>> | undefined;

      const logs = await printed(async () => {
        failed = await refusal(await callApi(base, '/v1/repositories'));
      });

      assert.deepEqual(failed, {
        status: 503,
        error: { code: 'github_unavailable', message: "Couldn't reach GitHub. Try again in a moment." },
      });

      assert.match(logs, /Repository list failed/);
      assert.doesNotMatch(logs, /ghs_fake_installation_token/);
      assert.equal((await fetch(new URL('/v1/repositories', base))).status, 401);
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});

test('the repository list is empty when the App is installed nowhere, and refused when GitHub is down', async () => {
  const fake = await FakeGitHub.create();

  try {
    await fake.repo('octo', 'app');
    fake.notInstalled.add('octo');

    await withWorker(onFake(fake), async (base) => {
      assert.deepEqual(await (await callApi(base, '/v1/repositories')).json(), { repositories: [] });
    });

    fake.appDown = true;

    await withWorker(onFake(fake), async (base) => {
      assert.equal((await refusal(await callApi(base, '/v1/repositories'))).error.code, 'github_unavailable');
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});
