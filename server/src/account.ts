/**
 * Path: server/src/account.ts
 * Used by: server/src/index.ts.
 * Purpose: GET /v1/account (who is signed in, from what sign-in stored) and GET /v1/repositories (every repository the GitHub App's installations reach, newest push first).
 */

import { Account, ListRepositoriesResponse, type Repository } from '@cloud-swe/protocol/account';
import { canonicalRepoUrl, repoName } from '@cloud-swe/protocol/git';
import type { Hono } from 'hono';

import { credentialsStub, type Env } from './env.ts';
import { apiError, logFault } from './errors.ts';
import { installationRepositories } from './github.ts';

type Listed = Awaited<ReturnType<typeof installationRepositories>>[number];

function repository(listed: Listed): Repository | undefined {
  const url = canonicalRepoUrl(`https://github.com/${listed.full_name}`);

  return url === undefined
    ? undefined
    : {
        url,
        name: repoName(url),
        private: listed.private,
        defaultBranch: listed.default_branch,
        // GitHub writes whole seconds; every time the API sends has milliseconds, as toISOString writes it.
        pushedAt: listed.pushed_at ? new Date(listed.pushed_at).toISOString() : null,
      };
}

// A repository never pushed to sorts as the oldest; two of those compare as NaN, which falls through to the name.
const pushed = (listed: Repository) => (listed.pushedAt === null ? -Infinity : Date.parse(listed.pushedAt));

/** Newest push first, then by name, each URL once: a repository pushed between two page reads can be listed twice. */
function newestFirst(listed: Listed[]): Repository[] {
  const byUrl = new Map<string, Repository>();

  for (const row of listed) {
    const parsed = repository(row);

    if (parsed && !byUrl.has(parsed.url)) byUrl.set(parsed.url, parsed);
  }

  return [...byUrl.values()].sort((a, b) => pushed(b) - pushed(a) || a.name.localeCompare(b.name));
}

export function accountRoutes(app: Hono<{ Bindings: Env }>) {
  app.get('/v1/account', async (c) => {
    // Sign-in stores the profile; without it, nothing here would be true.
    const identity = await credentialsStub(c.env).githubIdentity();
    const id = c.env.GITHUB_ALLOWED_USER_ID;

    if (!identity || !id) return apiError('github_identity_missing');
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
      const tokens = await credentialsStub(c.env).everyInstallationToken();
      listed = (await Promise.all(tokens.map((token) => installationRepositories(token)))).flat();
    } catch (error) {
      logFault('Repository list failed', error instanceof Error ? error : new Error('unknown'));

      return apiError('github_unavailable');
    }

    c.header('Cache-Control', 'no-store');

    return c.json(ListRepositoriesResponse.parse({ repositories: newestFirst(listed) }));
  });
}
