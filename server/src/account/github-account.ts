import {
  Account,
  BRANCH_LIMIT,
  GitHubApp,
  ListBranchesQuery,
  ListBranchesResponse,
  ListRepositoriesResponse,
  type Repository,
} from '@cloud-swe/protocol/account';
import { BranchName, canonicalRepoUrl, repoName } from '@cloud-swe/protocol/git';

import { apiError, logFault, parse, refusal } from '../lib/errors.ts';
import { queryOf, type Routes } from '../lib/http.ts';
import type { Services } from '../services.ts';
import { installationRepositories, installPage, repositoryBranches } from './github.ts';

type Listed = Awaited<ReturnType<typeof installationRepositories>>[number];

/** Newest push first, then by name, each URL once: a repository pushed between two page reads can be listed twice. */
function newestFirst(listed: Listed[]): Repository[] {
  const byUrl = new Map<string, Repository>();

  for (const row of listed) {
    const url = canonicalRepoUrl(`https://github.com/${row.full_name}`);

    if (url === undefined || byUrl.has(url)) continue;

    byUrl.set(url, {
      url,
      name: repoName(url),
      private: row.private,
      defaultBranch: row.default_branch,
      // GitHub writes whole seconds; every time the API sends has milliseconds, as toISOString writes it.
      pushedAt: row.pushed_at ? new Date(row.pushed_at).toISOString() : null,
    });
  }

  // A repository never pushed to sorts as the oldest.
  return [...byUrl.values()].sort(
    (a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? '') || a.name.localeCompare(b.name),
  );
}

/** What GitHub answers. When it doesn't, the request ends with that. */
const fromGitHub = <T>(about: string, ask: () => Promise<T>): Promise<T> =>
  ask().catch((error: unknown) => {
    logFault(`${about} failed`, error);
    throw refusal('github_unavailable');
  });

export const accountRoutes = ({ env, credentials }: Services): Routes => ({
  '/v1/account': {
    GET() {
      // Sign-in stores the profile; without it, nothing here would be true.
      const identity = credentials.githubIdentity();
      const id = env.GITHUB_ALLOWED_USER_ID;

      if (!identity) return apiError('github_identity_missing');

      return Response.json(
        Account.parse({
          github: {
            id,
            login: identity.login,
            name: identity.name,
            avatarUrl: `https://avatars.githubusercontent.com/u/${id}?v=4`,
          },
        }),
      );
    },
  },
  '/v1/repositories': {
    // ponytail: every installation is read on each request; cache the list if it is ever opened often.
    async GET() {
      const listed = await fromGitHub('Repository list', async () => {
        const tokens = await credentials.everyInstallationToken();

        return Promise.all(tokens.map((token) => installationRepositories(token)));
      });

      return Response.json(ListRepositoriesResponse.parse({ repositories: newestFirst(listed.flat()) }));
    },
  },
  '/v1/repositories/branches': {
    async GET(request) {
      const name = repoName(parse(ListBranchesQuery, queryOf(request)).repo);

      const branches = await fromGitHub('Branch list', async () => {
        const access = await credentials.githubAccess(name.split('/')[0] ?? null, false);

        return access ? repositoryBranches(access.token, name, BRANCH_LIMIT) : [];
      });

      // Git allows names that a chat can't start from.
      const usable = branches.filter((branch) => BranchName.safeParse(branch).success);

      return Response.json(ListBranchesResponse.parse({ branches: usable }));
    },
  },
  '/v1/github-app': {
    async GET() {
      const [installUrl, accounts] = await fromGitHub('GitHub App lookup', () =>
        Promise.all([installPage(env), credentials.installedOn()]),
      );

      return Response.json(GitHubApp.parse({ installUrl, accounts }));
    },
  },
});
