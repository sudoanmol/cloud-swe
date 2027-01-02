// The only GitHub client. It never logs or returns a token.

import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import { logCallFailed } from '../lib/errors.ts';

// Resolved at sign-in from the allowed GitHub account; identity values are not secrets and may enter a sandbox.
export const GitIdentity = z.strictObject({
  login: z.string().min(1).max(100),
  name: z.string().min(1).max(256),
  email: z.string().min(3).max(320),
});

export type GitIdentity = z.infer<typeof GitIdentity>;

/** status 0 means the request never got an answer, so its effect is unknown. */
export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(status === 0 ? 'GitHub request failed' : `GitHub returned ${status}`);
    this.status = status;
  }
}

/** One request to GitHub. The text of its own errors is never surfaced. */
async function send<S extends z.ZodType>(schema: S, url: string, init: RequestInit): Promise<z.output<S>> {
  const response = await fetch(url, { ...init, redirect: 'manual', signal: timeoutSignal(15_000) }).catch(() => {
    logCallFailed('github', { status: 0 });
    throw new GitHubError(0);
  });

  const parsed = schema.safeParse(await response.json().catch(() => null));

  if (!response.ok || !parsed.success) {
    logCallFailed('github', { status: response.status });
    throw new GitHubError(response.status);
  }

  return parsed.data;
}

/** One API request. */
const ask = <S extends z.ZodType>(schema: S, token: string, path: string, init: RequestInit = {}) =>
  send(schema, `https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'User-Agent': 'cloud-swe',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

const GitHubUser = z.object({
  id: z.number().int(),
  login: z.string().min(1),
  name: z.string().nullable(),
});

// An enterprise account has no login, so one is not required.
const GitHubInstallations = z.array(
  z.object({
    id: z.number().int(),
    account: z.object({ login: z.string().optional() }).nullable(),
    permissions: z.record(z.string(), z.string()),
  }),
);

const GitHubInstallationToken = z.object({ token: z.string().min(1), expires_at: z.iso.datetime() });

/**
 * An installation token, which lasts an hour, is replaced this long before it expires, so whatever holds it can finish.
 * The token cache and the sandbox's copy share the margin: once the copy is due, the cache has a new one.
 */
export const GITHUB_TOKEN_MARGIN_MS = 15 * 60 * 1000;

// The App's own page, which its installation page is under.
const GitHubAppPage = z.object({ html_url: z.url() });

type AppEnv = Pick<Env, 'GITHUB_APP_CLIENT_ID' | 'GITHUB_APP_PRIVATE_KEY'>;

async function appJwt(env: AppEnv): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  // GitHub allows ten minutes at most; the backdated start covers clock drift.
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(env.GITHUB_APP_CLIENT_ID)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(await importPKCS8(env.GITHUB_APP_PRIVATE_KEY, 'RS256'));
}

/** Where a person installs the App on an account, or changes which repositories it reaches. */
export async function installPage(env: AppEnv): Promise<string> {
  const { html_url: page } = await ask(GitHubAppPage, await appJwt(env), '/app');

  return `${page}/installations/new`;
}

/** What a token is asked for: an installation, and the only permissions the token gets, or all the App has there. */
export type TokenRequest = { installation: number; permissions?: Record<string, string> };

/** The permissions GitHub gives only to write. Asking to read them is an error. */
const WRITE_ONLY = new Set(['workflows', 'profile']);

const readOnly = (permissions: Record<string, string>) =>
  Object.fromEntries(
    Object.keys(permissions)
      .filter((name) => !WRITE_ONLY.has(name))
      .map((name) => [name, 'read']),
  );

/**
 * How to ask for a token of each account the App is installed on, by lower-case login: one that may do all the App may,
 * and one that reads the same and changes nothing.
 * ponytail: the first 100 installations; follow the Link header if one owner ever has more.
 */
export async function appInstallations(
  env: AppEnv,
): Promise<Map<string, { full: TokenRequest; readOnly: TokenRequest }>> {
  const listed = await ask(GitHubInstallations, await appJwt(env), '/app/installations?per_page=100');

  return new Map(
    listed.flatMap(({ id: installation, account, permissions }) => {
      const tokens = { full: { installation }, readOnly: { installation, permissions: readOnly(permissions) } };

      return account?.login ? [[account.login.toLowerCase(), tokens]] : [];
    }),
  );
}

/** A token for every repository the installation was given. */
export async function mintInstallationToken(env: AppEnv, { installation, permissions }: TokenRequest) {
  return ask(GitHubInstallationToken, await appJwt(env), `/app/installations/${installation}/access_tokens`, {
    method: 'POST',
    ...(permissions && { body: JSON.stringify({ permissions }) }),
  });
}

const GitHubRepositories = z.object({
  total_count: z.number().int(),
  repositories: z.array(
    z.object({
      full_name: z.string(),
      private: z.boolean(),
      default_branch: z.string(),
      pushed_at: z.iso.datetime().nullish(),
    }),
  ),
});

/** Pages of 100 read per installation, so one installation lists at most 1,000 repositories. */
const REPOSITORY_PAGES = 10;

/** The repositories an installation's token reaches, in GitHub's order, up to REPOSITORY_PAGES pages. */
export async function installationRepositories(token: string) {
  const repositories: z.output<typeof GitHubRepositories>['repositories'] = [];

  for (let page = 1; page <= REPOSITORY_PAGES; page++) {
    const listed = await ask(GitHubRepositories, token, `/installation/repositories?per_page=100&page=${page}`);

    repositories.push(...listed.repositories);

    if (listed.repositories.length === 0 || repositories.length >= listed.total_count) break;
  }

  return repositories;
}

const GitHubBranches = z.array(z.object({ name: z.string() }));

/** The first `limit` branches of a repository (`owner/repo`), in GitHub's order. */
export async function repositoryBranches(token: string, name: string, limit: number): Promise<string[]> {
  const branches: string[] = [];

  for (let page = 1; branches.length < limit; page++) {
    const listed = await ask(GitHubBranches, token, `/repos/${name}/branches?per_page=100&page=${page}`);
    branches.push(...listed.map((branch) => branch.name));
    if (listed.length < 100) break;
  }

  return branches.slice(0, limit);
}

export const githubProfile = (userToken: string) => ask(GitHubUser, userToken, '/user');

// A refused code is a 200 whose body has an `error` instead of a token.
const UserToken = z.object({ access_token: z.string().min(1).optional() });

type Exchange = { code: string; verifier: string; redirectUri: string };

/** The user token a sign-in's one-time code is good for, or undefined when GitHub refuses the code. */
export async function exchangeUserCode(
  env: Pick<Env, 'GITHUB_APP_CLIENT_ID' | 'GITHUB_APP_CLIENT_SECRET'>,
  { code, verifier, redirectUri }: Exchange,
): Promise<string | undefined> {
  const granted = await send(UserToken, 'https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'User-Agent': 'cloud-swe' },
    body: new URLSearchParams({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
  });

  return granted.access_token;
}

/** The co-author credit always uses the noreply address, so a private email never reaches a repository or sandbox. */
export function gitIdentity(profile: z.output<typeof GitHubUser>): GitIdentity {
  return {
    login: profile.login,
    name: profile.name?.trim() || profile.login,
    email: `${profile.id}+${profile.login}@users.noreply.github.com`,
  };
}
