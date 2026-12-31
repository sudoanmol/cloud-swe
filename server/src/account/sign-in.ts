import { createHash, randomBytes } from 'node:crypto';

import { AuthToken } from '@cloud-swe/protocol/credentials';
import { z } from 'zod';

import { decode } from '../db/state.ts';
import type { Env } from '../env.ts';
import { apiError, logEvent } from '../lib/errors.ts';
import { type Incoming, queryOf, type Routes } from '../lib/http.ts';
import { sameSecret } from '../lib/ids.ts';
import type { Services } from '../services.ts';
import { exchangeUserCode, GitHubError, githubProfile, gitIdentity } from './github.ts';

const BASE_PATH = '/v1/auth';
const CALLBACK_PATH = `${BASE_PATH}/callback/github`;
const DAY_MS = 86_400_000;

/** A session ends this long after its last use, counted by the day. */
const SESSION_MS = 30 * DAY_MS;

/** How long GitHub's page may stay open before its answer is refused. */
const SIGN_IN_SECONDS = 600;

/**
 * The sign-in under way, sealed in a cookie of the browser that started it: GitHub's answer counts only in that
 * browser, and nothing is stored until it does. `__Host-` makes the browser keep it to this exact https host. A server
 * on http is on localhost (env.ts), where Safari takes neither the prefix nor `Secure`.
 */
const signInCookie = ({ APP_URL }: Env) =>
  APP_URL.startsWith('https:')
    ? { name: '__Host-cloud-swe-sign-in', secure: true }
    : { name: 'cloud-swe-sign-in', secure: false };

// What the cookie's content is sealed for (db/vault.ts).
const SEALED_FOR = 'sign-in-cookie';

const PendingSignIn = z.object({
  state: z.string(),
  // For GitHub's PKCE check.
  verifier: z.string(),
  expiresAt: z.number(),
});

const CallbackQuery = z.object({ code: z.string().min(1), state: z.string().min(1) });
const secret = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

function createSession({ db }: Services, githubId: string): string {
  const token = secret();
  const now = Date.now();
  db.sql.query('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now);
  db.sql
    .query('INSERT INTO auth_sessions (token_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash(token), githubId, now, now + SESSION_MS);

  return token;
}

const bearer = (request: Request) => /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];

/** Whether the token belongs to a live session of the allowed account; changing the ID locks out older sessions. */
export function signedIn({ db, env }: Services, token: string): boolean {
  const now = Date.now();

  const session = db.sql
    .query<{ github_id: string; expires_at: number }, [string]>(
      'SELECT github_id, expires_at FROM auth_sessions WHERE token_hash = ?',
    )
    .get(hash(token));

  if (!session || session.expires_at <= now || session.github_id !== env.GITHUB_ALLOWED_USER_ID) return false;

  // At most one write a day, however often the token is used.
  if (session.expires_at < now + SESSION_MS - DAY_MS) {
    db.sql.query('UPDATE auth_sessions SET expires_at = ? WHERE token_hash = ?').run(now + SESSION_MS, hash(token));
  }

  return true;
}

/** The token of the live session a request comes with. */
export function sessionOf(services: Services, request: Request): string | undefined {
  const token = bearer(request);

  return token && signedIn(services, token) ? token : undefined;
}

/** Refuses a request without a live session. */
export const requireSignIn = (services: Services) => (request: Request) =>
  sessionOf(services, request) ? undefined : apiError('unauthorized');

/** The allowed account's ID once GitHub confirms it is the one signing in; undefined for anyone else or a spent code. */
async function confirmedAccount({ env, credentials }: Services, code: string, verifier: string) {
  const userToken = await exchangeUserCode(env, { code, verifier, redirectUri: env.APP_URL + CALLBACK_PATH });

  if (userToken === undefined) return undefined;
  // GitHub's token is used for this one read and never kept.
  const profile = await githubProfile(userToken);

  if (String(profile.id) !== env.GITHUB_ALLOWED_USER_ID) return undefined;
  credentials.setGitHubIdentity(gitIdentity(profile));

  return String(profile.id);
}

/**
 * Open GET /v1/auth/login in a browser. GitHub then returns to the callback, which shows the token a client sends as
 * `Authorization: Bearer <token>`.
 */
export function authRoutes(services: Services): Routes {
  const { env, db } = services;
  const cookie = signInCookie(env);

  /** Sets the sign-in cookie, or ends it with no value: a browser takes either only with all of its attributes. */
  const setPending = ({ cookies }: Incoming, value: string, maxAge: number) =>
    cookies.set(cookie.name, value, { path: '/', secure: cookie.secure, httpOnly: true, sameSite: 'lax', maxAge });

  return {
    [`${BASE_PATH}/login`]: {
      GET(request) {
        const pending = { state: secret(), verifier: secret(), expiresAt: Date.now() + SIGN_IN_SECONDS * 1000 };
        const sealed = Buffer.from(db.vault.seal(SEALED_FOR, JSON.stringify(pending))).toString('base64url');
        setPending(request, sealed, SIGN_IN_SECONDS);

        return redirect(
          `https://github.com/login/oauth/authorize?${new URLSearchParams({
            client_id: env.GITHUB_APP_CLIENT_ID,
            redirect_uri: env.APP_URL + CALLBACK_PATH,
            state: pending.state,
            code_challenge: hash(pending.verifier),
            code_challenge_method: 'S256',
          }).toString()}`,
        );
      },
    },

    [CALLBACK_PATH]: {
      async GET(request) {
        const query = CallbackQuery.safeParse(queryOf(request));
        const pending = pendingSignIn(services, request.cookies.get(cookie.name));
        setPending(request, '', 0);

        // GitHub also returns here with an error instead of a code, when the person declines.
        if (!query.success || !pending || !sameSecret(query.data.state, pending.state)) return apiError('unauthorized');
        let githubId: string | undefined;

        try {
          githubId = await confirmedAccount(services, query.data.code, pending.verifier);
        } catch (error) {
          if (!(error instanceof GitHubError)) throw error;
          logEvent('GitHub sign-in failed', { status: error.status }, 'warn');

          return apiError('github_unavailable');
        }

        return githubId === undefined
          ? apiError('unauthorized')
          : Response.json(AuthToken.parse({ token: createSession(services, githubId) }));
      },
    },

    [`${BASE_PATH}/sign-out`]: {
      POST(request) {
        db.sql.query('DELETE FROM auth_sessions WHERE token_hash = ?').run(hash(bearer(request) ?? ''));

        return new Response(null, { status: 204 });
      },
    },
  };
}

const redirect = (to: string) => new Response(null, { status: 302, headers: { Location: to } });

/** The sign-in this browser started, or undefined when there is none, it is too old, or its cookie was changed. */
function pendingSignIn({ db }: Services, cookie: string | null) {
  if (!cookie) return undefined;

  try {
    const pending = decode(PendingSignIn, db.vault.open(SEALED_FOR, Buffer.from(cookie, 'base64url')));

    return pending.expiresAt > Date.now() ? pending : undefined;
  } catch {
    return undefined;
  }
}
