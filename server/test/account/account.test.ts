import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test from 'node:test';

import { Account, GitHubApp, ListBranchesResponse, ListRepositoriesResponse } from '@cloud-swe/protocol/account';

import { FakeGitHub } from '../support/github-fake.ts';
import { callApi, printed, refusal } from '../support/rig.ts';
import { type Outbound, testServer } from '../support/server.ts';

const profile = { login: 'octo', name: 'Octo Cat', email: '42+octo@users.noreply.github.com' };

/** A server whose GitHub is `fake`, closed when `run` ends. */
async function withGitHub(
  fake: FakeGitHub,
  run: (base: string) => Promise<void>,
  outbound: Outbound = (request) => fake.handle(request),
) {
  await using server = await testServer(fake.appSettings, outbound);

  server.services().credentials.setGitHubIdentity(profile);
  await run(server.url('/'));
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
        github: { id: '42', login: 'octo', name: 'Octo Cat' },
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

test('the avatar comes by way of the server, and only as a picture', async () => {
  const fake = await FakeGitHub.create();
  let type = 'image/png';
  const asked: string[] = [];

  const outbound: Outbound = ({ url }) => {
    asked.push(url);

    return new Response('picture', { headers: { 'Content-Type': type } });
  };

  try {
    await withGitHub(
      fake,
      async (base) => {
        const answer = await callApi(base, '/v1/account/avatar');
        assert.equal(await answer.text(), 'picture');
        assert.equal(answer.headers.get('Content-Type'), 'image/png');
        assert.equal(answer.headers.get('Cache-Control'), 'private, max-age=86400');
        assert.deepEqual(asked, ['https://avatars.githubusercontent.com/u/42?s=96&v=4']);
        assert.equal((await fetch(new URL('/v1/account/avatar', base))).status, 401);

        type = 'text/html';
        assert.equal((await refusal(await callApi(base, '/v1/account/avatar'))).code, 'github_unavailable');
      },
      outbound,
    );
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});

test('missing GitHub profile is 409, and an uninstalled App returns an empty repository list', async () => {
  await using server = await testServer();

  assert.deepEqual(await refusal(await callApi(server.url('/'), '/v1/account')), {
    status: 409,
    code: 'github_identity_missing',
  });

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

test('at most 1,000 repositories of an installation are listed, each once', async () => {
  const fake = await FakeGitHub.create();

  try {
    await fake.repo('octo', 'first');
    for (let index = 0; index < 1_100; index++) fake.pushedAt.set(`octo/r${index}`, null);

    const installations: string[] = [];

    const moving: Outbound = async (request) => {
      if (request.url.includes('/app/installations?')) installations.push(new URL(request.url).search);
      const response = await fake.handle(request);

      // A push between two page reads puts one more repository at the top, so page 2 starts with the last of page 1.
      if (new URL(request.url).searchParams.get('page') === '1') {
        const listed = [...fake.pushedAt];
        fake.pushedAt.clear();
        for (const [name, at] of [['octo/pushed', null] as const, ...listed]) fake.pushedAt.set(name, at);
      }

      return response;
    };

    await withGitHub(
      fake,
      async (base) => {
        const response = await callApi(base, '/v1/repositories');
        const { repositories } = ListRepositoriesResponse.parse(await response.json());
        assert.deepEqual(installations, ['?per_page=100'], 'one page of installations');
        assert.equal(fake.count(/^GET \/installation\/repositories/), 10);
        assert.equal(repositories.filter(({ name }) => name === 'octo/r98').length, 1, 'on two pages, listed once');
        assert.equal(repositories.length, 999);
      },
      moving,
    );
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});

test('a repository lists its branches, without the names no chat can start from', async () => {
  const fake = await FakeGitHub.create();

  try {
    await fake.repo('octo', 'app');
    fake.branches = [...Array.from({ length: 100 }, (_, n) => `topic-${n}`), '-odd', 'main'];

    await withGitHub(fake, async (base) => {
      const branches = async (repo: string) =>
        callApi(base, `/v1/repositories/branches?repo=${encodeURIComponent(repo)}`);
      const listed = ListBranchesResponse.parse(await (await branches('https://github.com/octo/app')).json()).branches;
      assert.equal(listed.length, 101);
      assert.equal(listed.at(-1), 'main');
      assert.equal(listed.includes('-odd'), false);

      await printed(async () => {
        const missing = await refusal(await branches('https://github.com/stranger/app'));
        assert.deepEqual(missing, { status: 503, code: 'github_unavailable' });
      });
      assert.equal((await branches('https://gitlab.com/octo/app')).status, 400);
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});

test('a key that GitHub does not know is told apart from a GitHub that is gone', async () => {
  const fake = await FakeGitHub.create();

  try {
    await withGitHub(fake, async (base) => {
      fake.handle = () => Promise.resolve(Response.json({ message: 'Bad credentials' }, { status: 401 }));

      await printed(async () => {
        for (const path of ['/v1/github-app', '/v1/repositories']) {
          const refused = await refusal(await callApi(base, path));
          assert.deepEqual(refused, { status: 502, code: 'github_app_refused' });
        }
      });
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});

test('the App says where to install it, and an account it was just installed on is there at once', async () => {
  const fake = await FakeGitHub.create();

  try {
    await fake.repo('octo', 'app');
    fake.notInstalled.add('octo');

    await withGitHub(fake, async (base) => {
      const app = async () => GitHubApp.parse(await (await callApi(base, '/v1/github-app')).json());
      const installUrl = 'https://github.com/apps/fake-app/installations/new';
      assert.deepEqual(await app(), { installUrl, accounts: [] });

      fake.notInstalled.delete('octo');
      assert.deepEqual(await app(), { installUrl, accounts: ['octo'] });
      const { repositories } = ListRepositoriesResponse.parse(await (await callApi(base, '/v1/repositories')).json());
      assert.equal(repositories.length, 1);
    });
  } finally {
    await rm(fake.root, { recursive: true, force: true });
  }
});
