/**
 * Path: server/test/account.test.ts
 * Used by: bun run test.
 * Purpose: GET /v1/account names the signed-in account from what sign-in stored, and GET /v1/repositories lists every installation's repositories newest push first, or a plain error when GitHub fails.
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { Account, ListRepositoriesResponse } from '@cloud-swe/protocol/account';

import { FakeGitHub } from './github-fake.ts';
import { callApi, printed } from './rig.ts';
import { type Outbound, testServer } from './server.ts';

const profile = { login: 'octo', name: 'Octo Cat', email: '42+octo@users.noreply.github.com' };

/** A server whose GitHub is `fake`, closed when `run` ends. */
async function withGitHub(fake: FakeGitHub, run: (base: string) => Promise<void>) {
  const outbound: Outbound = (request) => fake.handle(request);
  const server = await testServer(fake.appSettings, outbound);

  try {
    server.services().credentials.setGitHubIdentity(profile);
    await run(server.url('/'));
  } finally {
    await server.close();
  }
}

async function refusal(response: Response) {
  return { status: response.status, code: ApiError.parse(await response.json()).error.code };
}

test('account and repositories: signed-in profile, multi-installation pagination, ordering, and GitHub failures', async () => {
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
    fake.repositoriesPerPage = 2;

    await withGitHub(fake, async (base) => {
      const account = await callApi(base, '/v1/account');
      assert.equal(account.status, 200);
      assert.equal(account.headers.get('Cache-Control'), 'no-store');
      assert.deepEqual(Account.parse(await account.json()), {
        github: {
          id: '42',
          login: 'octo',
          name: 'Octo Cat',
          avatarUrl: 'https://avatars.githubusercontent.com/u/42?v=4',
        },
      });
      assert.equal((await fetch(new URL('/v1/account', base))).status, 401);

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

      assert.deepEqual(failed, { status: 503, code: 'github_unavailable' });
      assert.match(logs, /Repository list failed/);
      assert.doesNotMatch(logs, /ghs_fake_installation_token/);
      assert.equal((await fetch(new URL('/v1/repositories', base))).status, 401);
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});

test('missing GitHub profile is 409, and an uninstalled App returns an empty repository list', async () => {
  const server = await testServer();

  try {
    assert.deepEqual(await refusal(await callApi(server.url('/'), '/v1/account')), {
      status: 409,
      code: 'github_identity_missing',
    });
  } finally {
    await server.close();
  }

  const fake = await FakeGitHub.create();

  try {
    await fake.repo('octo', 'app');
    fake.notInstalled.add('octo');

    await withGitHub(fake, async (base) => {
      assert.deepEqual(await (await callApi(base, '/v1/repositories')).json(), { repositories: [] });
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});
