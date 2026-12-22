/**
 * Path: server/src/github.ts
 * Used by: server/src/{account,auth,credentials}.ts, server/src/sandbox/sync.ts.
 * Purpose: The only GitHub client, with the reads and responses more than one caller shares. Also trades a sign-in code for a user token, lists the App's installations, mints their tokens, lists the repositories they reach and reads the signed-in account. Never logs or returns a token; failures are GitHubError with a status.
 */

import type { GitIdentity } from '@cloud-swe/protocol/credentials';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

import type { Env } from './env.ts';

const API = 'https://api.github.com';

/** status 0 means the request never got an answer, so its effect is unknown. */
export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export async function github(
  token: string | undefined,
  method: Method,
  path: string,
  body?: Json,
  accept = 'application/vnd.github+json',
): Promise<Response> {
  const headers = new Headers({
    Accept: accept,
    'User-Agent': 'cloud-swe',
    'X-GitHub-Api-Version': '2022-11-28',
  });

  if (token) headers.set('Authorization', 'Bearer ' + token);

  const init: RequestInit = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) };

  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(body);
  }

  try {
    return await fetch(API + path, init);
  } catch {
    throw new GitHubError(0, 'GitHub request failed');
  }
}

/** Upstream error text is never surfaced. */
export async function githubJson<S extends z.ZodType>(
  schema: S,
  token: string | undefined,
  method: Method,
  path: string,
  body?: Json,
): Promise<z.output<S>> {
  const response = await github(token, method, path, body);

  if (!response.ok) {
    await response.body?.cancel();
    throw new GitHubError(response.status, `GitHub returned ${response.status}`);
  }

  const parsed = schema.safeParse(await response.json().catch(() => null));

  if (!parsed.success) throw new GitHubError(response.status, 'Unexpected GitHub response');

  return parsed.data;
}

const GitHubUser = z.object({
  id: z.number().int(),
  login: z.string().min(1),
  name: z.string().nullable(),
});

// An enterprise account has no login, so one is not required.
const GitHubInstallations = z.array(
  z.object({ id: z.number().int(), account: z.object({ login: z.string().optional() }).nullable() }),
);

const GitHubInstallationToken = z.object({ token: z.string().min(1), expires_at: z.iso.datetime() });

/**
 * An installation token, which lasts an hour, is replaced this long before it expires, so whatever holds it can finish.
 * The token cache and the sandbox's copy share the margin: once the copy is due, the cache has a new one.
 */
export const GITHUB_TOKEN_MARGIN_MS = 15 * 60 * 1000;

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

/**
 * The installation ID of each account the App is installed on, by lower-case login.
 * ponytail: the first 100 installations; follow the Link header if one owner ever has more.
 */
export async function appInstallations(env: AppEnv): Promise<Map<string, number>> {
  const listed = await githubJson(GitHubInstallations, await appJwt(env), 'GET', '/app/installations?per_page=100');

  return new Map(listed.flatMap(({ id, account }) => (account?.login ? [[account.login.toLowerCase(), id]] : [])));
}

/** A token for every repository the installation was given, with all the App's permissions. */
export async function mintInstallationToken(env: AppEnv, installation: number) {
  return githubJson(
    GitHubInstallationToken,
    await appJwt(env),
    'POST',
    `/app/installations/${installation}/access_tokens`,
  );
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
    const listed = await githubJson(
      GitHubRepositories,
      token,
      'GET',
      `/installation/repositories?per_page=100&page=${page}`,
    );

    repositories.push(...listed.repositories);

    if (listed.repositories.length === 0 || repositories.length >= listed.total_count) break;
  }

  return repositories;
}

export const githubProfile = (userToken: string) => githubJson(GitHubUser, userToken, 'GET', '/user');

// A refused code is a 200 whose body has an `error` instead of a token.
const UserToken = z.object({ access_token: z.string().min(1).optional() });

type Exchange = { code: string; verifier: string; redirectUri: string };

/** The user token a sign-in's one-time code is good for, or undefined when GitHub refuses the code. */
export async function exchangeUserCode(
  env: Pick<Env, 'GITHUB_APP_CLIENT_ID' | 'GITHUB_APP_CLIENT_SECRET'>,
  { code, verifier, redirectUri }: Exchange,
): Promise<string | undefined> {
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'User-Agent': 'cloud-swe' },
    body: new URLSearchParams({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new GitHubError(0, 'GitHub request failed');
  });

  const parsed = UserToken.safeParse(await response.json().catch(() => null));

  if (!response.ok || !parsed.success) throw new GitHubError(response.status, `GitHub returned ${response.status}`);

  return parsed.data.access_token;
}

/** The co-author credit always uses the noreply address, so a private email never reaches a repository or sandbox. */
export function gitIdentity(profile: z.output<typeof GitHubUser>): GitIdentity {
  return {
    login: profile.login,
    name: profile.name?.trim() || profile.login,
    email: `${profile.id}+${profile.login}@users.noreply.github.com`,
  };
}
