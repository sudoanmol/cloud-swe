import { Account, ListRepositoriesResponse, type Repository } from '@cloud-swe/protocol/account';
import { canonicalRepoUrl, repoName } from '@cloud-swe/protocol/git';
import type { Hono } from 'hono';

import { apiError, logFault } from '../lib/errors.ts';
import type { Services } from '../services.ts';
import { installationRepositories } from './github.ts';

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

export function accountRoutes(app: Hono, { env, credentials }: Services) {
  app.get('/v1/account', (c) => {
    // Sign-in stores the profile; without it, nothing here would be true.
    const identity = credentials.githubIdentity();
    const id = env.GITHUB_ALLOWED_USER_ID;

    if (!identity) return apiError('github_identity_missing');
    c.header('Cache-Control', 'no-store');

    return c.json(
      Account.parse({
        github: {
          id,
          login: identity.login,
          name: identity.name,
          avatarUrl: `https://avatars.githubusercontent.com/u/${id}?v=4`,
        },
      }),
    );
  });

  // ponytail: every installation is read on each request; cache the list if it is ever opened often.
  app.get('/v1/repositories', async (c) => {
    let listed: Listed[];

    try {
      const tokens = await credentials.everyInstallationToken();
      listed = (await Promise.all(tokens.map((token) => installationRepositories(token)))).flat();
    } catch (error) {
      logFault('Repository list failed', error);

      return apiError('github_unavailable');
    }

    c.header('Cache-Control', 'no-store');

    return c.json(ListRepositoriesResponse.parse({ repositories: newestFirst(listed) }));
  });
}
