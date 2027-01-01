import { createHash, randomBytes } from 'node:crypto';

import { AuthToken, type SignInOutcome } from '@cloud-swe/protocol/credentials';
import { z } from 'zod';

import { decode } from '../db/state.ts';
import type { Env } from '../env.ts';
import { apiError, logEvent, parse } from '../lib/errors.ts';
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

/** The longest a browser keeps a cookie. The session in it ends by its own time. */
const COOKIE_SECONDS = 400 * 86_400;

type Cookie = { name: string; secure: boolean };

/**
 * A cookie no script can read. `__Host-` makes the browser keep it to this exact https host. A server on http is on
 * localhost (env.ts), where Safari takes neither the prefix nor `Secure`.
 */
const cookieNamed = ({ APP_URL }: Pick<Env, 'APP_URL'>, name: string): Cookie =>
  APP_URL.startsWith('https:') ? { name: `__Host-${name}`, secure: true } : { name, secure: false };

/**
 * The sign-in under way, sealed in a cookie of the browser that started it: GitHub's answer counts only in that
 * browser, and nothing is stored until it does.
 */
const signInCookie = (env: Env) => cookieNamed(env, 'cloud-swe-sign-in');
/** The session's token in a browser that is signed in. */
const sessionCookie = (env: Pick<Env, 'APP_URL'>) => cookieNamed(env, 'cloud-swe-session');

/** Sets a cookie, or ends it with no value: a browser takes either only with all of its attributes. */
const setCookie = ({ cookies }: Incoming, { name, secure }: Cookie, value: string, maxAge: number) =>
  cookies.set(name, value, { path: '/', secure, httpOnly: true, sameSite: 'lax', maxAge });

// What the cookie's content is sealed for (db/vault.ts).
const SEALED_FOR = 'sign-in-cookie';

const PendingSignIn = z.object({
  state: z.string(),
  // For GitHub's PKCE check.
  verifier: z.string(),
  show: z.literal('token').optional(),
  expiresAt: z.number(),
});

type PendingSignIn = z.infer<typeof PendingSignIn>;

// `show=token` is for a script: the browser then shows it a token, and isn't signed in itself.
const LoginQuery = z.strictObject({ show: z.literal('token').optional() });
// GitHub comes back with an error instead of a code when the person declines.
const CallbackQuery = z.object({ code: z.string().min(1), state: z.string().min(1) });
const DeclinedQuery = z.object({ error: z.literal('access_denied') });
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

/** Whether a script sent the request: it has its token in a header, and the web app has it in a cookie. */
export const isScript = (request: Request): boolean => bearer(request) !== undefined;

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

/**
 * The token in a browser's cookie. Another site can have the browser send that along, so whatever changes something, and
 * the live socket, counts only from our own page.
 */
function cookieToken({ APP_URL }: Env, request: Request): string | undefined {
  const isRead = request.method === 'GET' && !request.headers.has('Upgrade');
  if (!isRead && request.headers.get('Origin') !== new URL(APP_URL).origin) return undefined;

  return new Bun.CookieMap(request.headers.get('Cookie') ?? '').get(sessionCookie({ APP_URL }).name) ?? undefined;
}

/** The token of the live session a request comes with. */
export function sessionOf(services: Services, request: Request): string | undefined {
  const token = bearer(request) ?? cookieToken(services.env, request);

  return token && signedIn(services, token) ? token : undefined;
}

/** Refuses a request without a live session. */
export const requireSignIn = (services: Services) => (request: Request) =>
  sessionOf(services, request) ? undefined : apiError('unauthorized');

type Problem = Exclude<SignInOutcome, 'done'>;

/** The ID of the account that is signing in, once GitHub confirms that it is the allowed one, or why there is none. */
async function confirmedAccount(
  { env, credentials }: Services,
  code: string,
  verifier: string,
): Promise<{ githubId: string } | { problem: Problem }> {
  const userToken = await exchangeUserCode(env, { code, verifier, redirectUri: env.APP_URL + CALLBACK_PATH });

  if (userToken === undefined) return { problem: 'expired' };
  // GitHub's token is used for this one read and never kept.
  const profile = await githubProfile(userToken);

  if (String(profile.id) !== env.GITHUB_ALLOWED_USER_ID) return { problem: 'refused' };
  credentials.setGitHubIdentity(gitIdentity(profile));

  return { githubId: String(profile.id) };
}

/**
 * The web app opens GET /v1/auth/login. GitHub then returns the browser to the callback, which signs it in with a cookie
 * and goes back to the app with the outcome. With `?show=token` the callback answers with the token instead, which a
 * script sends as `Authorization: Bearer`, or with an API error.
 */
export function authRoutes(services: Services): Routes {
  const { env, db } = services;
  const cookie = signInCookie(env);

  return {
    [`${BASE_PATH}/login`]: {
      GET(request) {
        const { show } = parse(LoginQuery, queryOf(request));
        const expiresAt = Date.now() + SIGN_IN_SECONDS * 1000;
        const pending: PendingSignIn = { state: secret(), verifier: secret(), show, expiresAt };
        const sealed = Buffer.from(db.vault.seal(SEALED_FOR, JSON.stringify(pending))).toString('base64url');
        setCookie(request, cookie, sealed, SIGN_IN_SECONDS);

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
        setCookie(request, cookie, '', 0);

        const end = (problem: Problem) => {
          if (!pending?.show) return backToApp(problem);

          return apiError(problem === 'unavailable' ? 'github_unavailable' : 'unauthorized');
        };

        if (DeclinedQuery.safeParse(queryOf(request)).success) return end('cancelled');
        if (!query.success || !pending || !sameSecret(query.data.state, pending.state)) return end('expired');
        let confirmed;

        try {
          confirmed = await confirmedAccount(services, query.data.code, pending.verifier);
        } catch (error) {
          if (!(error instanceof GitHubError)) throw error;
          logEvent('GitHub sign-in failed', { status: error.status }, 'warn');

          return end('unavailable');
        }

        if ('problem' in confirmed) return end(confirmed.problem);
        const token = createSession(services, confirmed.githubId);

        if (pending.show) return Response.json(AuthToken.parse({ token }));
        setCookie(request, sessionCookie(env), token, COOKIE_SECONDS);

        return backToApp('done');
      },
    },

    [`${BASE_PATH}/sign-out`]: {
      POST(request) {
        const token = sessionOf(services, request);

        if (token) {
          db.sql.query('DELETE FROM auth_sessions WHERE token_hash = ?').run(hash(token));
          setCookie(request, sessionCookie(env), '', 0);
        }

        return new Response(null, { status: 204 });
      },
    },
  };
}

const redirect = (to: string) => new Response(null, { status: 302, headers: { Location: to } });
const backToApp = (outcome: SignInOutcome) => redirect(`/?sign-in=${outcome}`);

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
