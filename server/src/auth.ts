/**
 * Path: server/src/auth.ts
 * Used by: server/src/app.ts.
 * Purpose: Sign-in through the GitHub App, for one GitHub account only, handed to a browser or, with PKCE, to the app. Sessions are bearer tokens stored by their hash.
 */

import { createHash, randomBytes } from 'node:crypto';

import { APP_REDIRECT_URI, AuthToken, ExchangeSignInCodeRequest, LoginQuery } from '@cloud-swe/protocol/credentials';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';

import { decode } from './db/state.ts';
import type { Env } from './env.ts';
import { apiError, logEvent } from './errors.ts';
import { exchangeUserCode, GitHubError, githubProfile, gitIdentity } from './github.ts';
import { sameSecret } from './ids.ts';
import type { Services } from './services.ts';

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
 * on http is on localhost (env.ts), where Safari and the app's sign-in sheet take neither the prefix nor `Secure`.
 */
const signInCookie = ({ APP_URL }: Env) =>
  APP_URL.startsWith('https:')
    ? { name: '__Host-cloud-swe-sign-in', secure: true }
    : { name: 'cloud-swe-sign-in', secure: false };

// What the cookie's content is sealed for (db/vault.ts).
const SEALED_FOR = 'sign-in-cookie';

const PendingSignIn = z.object({
  state: z.string(),
  // The verifier for GitHub's own PKCE check, and the app's challenge when the app is signing in.
  verifier: z.string(),
  appChallenge: z.string().optional(),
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

const bearer = (c: Context) => /^Bearer (\S+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];

/** Whether the token belongs to a live session of the allowed account; changing the ID locks out older sessions. */
function signedIn({ db, env }: Services, token: string): boolean {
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

export const requireSignIn = (services: Services) => async (c: Context, next: () => Promise<void>) => {
  const token = bearer(c);

  if (!token || !signedIn(services, token)) return apiError('unauthorized');
  await next();

  return undefined;
};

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

/** Stores a one-time code for the app and returns it. The session is made only when the app exchanges it. */
function createCode({ db, env }: Services, githubId: string, codeChallenge: string): string {
  const code = secret();
  const now = Date.now();
  db.sql.query('DELETE FROM sign_in_codes WHERE expires_at <= ?').run(now);
  db.sql
    .query('INSERT INTO sign_in_codes (code_hash, code_challenge, github_id, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash(code), codeChallenge, githubId, now + env.SIGN_IN_CODE_TTL_SECONDS * 1000);

  return code;
}

/** Spends the code, whether or not the verifier is right, and returns the session token it was good for. */
function exchangeCode(services: Services, code: string, verifier: string): string | undefined {
  const row = services.db.sql
    .query<{ code_challenge: string; github_id: string; expires_at: number }, [string]>(
      'DELETE FROM sign_in_codes WHERE code_hash = ? RETURNING code_challenge, github_id, expires_at',
    )
    .get(hash(code));

  if (!row || row.expires_at <= Date.now() || !sameSecret(hash(verifier), row.code_challenge)) return undefined;

  return createSession(services, row.github_id);
}

/**
 * Open GET /v1/auth/login in a browser. GitHub then returns to the callback, which shows the token a client sends as
 * `Authorization: Bearer <token>`. The app adds a PKCE challenge to the login query (RFC 8252 and RFC 7636), gets a code
 * at APP_REDIRECT_URI instead, and trades it with its verifier at POST /v1/auth/exchange.
 */
export function authRoutes(app: Hono, services: Services) {
  const { env, db } = services;
  const cookie = signInCookie(env);

  app.use(`${BASE_PATH}/*`, async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get(`${BASE_PATH}/login`, (c) => {
    const query = LoginQuery.safeParse(c.req.query());

    if (!query.success) return apiError('invalid_request');
    const appSignIn = 'redirect_uri' in query.data ? query.data : undefined;

    if (appSignIn && appSignIn.redirect_uri !== APP_REDIRECT_URI) return apiError('invalid_redirect');

    const pending = {
      state: secret(),
      verifier: secret(),
      appChallenge: appSignIn?.code_challenge,
      expiresAt: Date.now() + SIGN_IN_SECONDS * 1000,
    };

    setCookie(c, cookie.name, Buffer.from(db.vault.seal(SEALED_FOR, JSON.stringify(pending))).toString('base64url'), {
      path: '/',
      secure: cookie.secure,
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: SIGN_IN_SECONDS,
    });

    return c.redirect(
      `https://github.com/login/oauth/authorize?${new URLSearchParams({
        client_id: env.GITHUB_APP_CLIENT_ID,
        redirect_uri: env.APP_URL + CALLBACK_PATH,
        state: pending.state,
        code_challenge: hash(pending.verifier),
        code_challenge_method: 'S256',
      }).toString()}`,
    );
  });

  app.get(CALLBACK_PATH, async (c) => {
    const query = CallbackQuery.safeParse(c.req.query());
    const pending = pendingSignIn(services, getCookie(c, cookie.name));
    deleteCookie(c, cookie.name, { path: '/', secure: cookie.secure });

    // GitHub also returns here with an error instead of a code, when the person declines.
    if (!query.success || !pending || !sameSecret(query.data.state, pending.state)) return apiError('unauthorized');
    let githubId: string | undefined;

    try {
      githubId = await confirmedAccount(services, query.data.code, pending.verifier);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      logEvent('GitHub sign-in failed', { status: error.status });

      return apiError('github_unavailable');
    }

    if (githubId === undefined) return apiError('unauthorized');

    if (pending.appChallenge === undefined)
      return c.json(AuthToken.parse({ token: createSession(services, githubId) }));
    const code = createCode(services, githubId, pending.appChallenge);

    return c.redirect(`${APP_REDIRECT_URI}?${new URLSearchParams({ code }).toString()}`);
  });

  // No bearer token yet: the code and verifier are the proof. Every failure is the same error, so none tells an
  // attacker which part was wrong, and the code is spent on its first try either way.
  app.post(`${BASE_PATH}/exchange`, async (c) => {
    const parsed = ExchangeSignInCodeRequest.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) return apiError('invalid_request');
    const token = exchangeCode(services, parsed.data.code, parsed.data.codeVerifier);

    return token === undefined ? apiError('invalid_sign_in_code') : c.json(AuthToken.parse({ token }));
  });

  app.post(`${BASE_PATH}/sign-out`, (c) => {
    db.sql.query('DELETE FROM auth_sessions WHERE token_hash = ?').run(hash(bearer(c) ?? ''));

    return c.body(null, 204);
  });
}

/** The sign-in this browser started, or undefined when there is none, it is too old, or its cookie was changed. */
function pendingSignIn({ db }: Services, cookie: string | undefined) {
  if (!cookie) return undefined;

  try {
    const pending = decode(PendingSignIn, db.vault.open(SEALED_FOR, Buffer.from(cookie, 'base64url')));

    return pending.expiresAt > Date.now() ? pending : undefined;
  } catch {
    return undefined;
  }
}
