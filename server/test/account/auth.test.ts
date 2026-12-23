import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';

import { Account } from '@cloud-swe/protocol/account';
import { APP_REDIRECT_URI, AuthToken } from '@cloud-swe/protocol/credentials';

import { refusal, storedText } from '../support/rig.ts';
import { type TestServer, testServer, token as clientToken } from '../support/server.ts';

const CALLBACK = 'https://cloud-swe.test/v1/auth/callback/github';

/** A PKCE verifier and its S256 challenge, as the app makes them. */
function pkce() {
  const verifier = randomBytes(32).toString('base64url');

  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** GitHub's code exchange and its API; the user token says which account signed in. */
function github() {
  const seen = { exchanges: 0, challenge: '' };

  const answer = async (request: Request) => {
    if (request.url === 'https://github.com/login/oauth/access_token') {
      seen.exchanges++;
      const form = new URLSearchParams(await request.text());

      const verified = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');

      const code = form.get('code');

      if (code === 'limited') return new Response('restricted', { status: 429 });

      return form.get('redirect_uri') === CALLBACK &&
        form.get('client_id') === 'app-client-id' &&
        form.get('client_secret') === 'app-client-secret' &&
        verified === seen.challenge &&
        code !== 'spent'
        ? Response.json({ access_token: `user-${code}`, token_type: 'bearer' })
        : Response.json({ error: 'bad_verification_code' });
    }

    if (request.url !== 'https://api.github.com/user') return undefined;

    return request.headers.get('Authorization')?.endsWith('intruder')
      ? Response.json({ id: 43, login: 'intruder', name: null })
      : Response.json({ id: 42, login: 'octo', name: 'Octo Cat' });
  };

  return { seen, answer };
}

type GitHub = ReturnType<typeof github>;

/** Follows a browser through /login and back from GitHub with `code`; `changed` alters GitHub's answer. */
async function signIn(server: TestServer, { seen }: GitHub, code: string, query = '', changed = { state: '' }) {
  const login = await fetch(server.url(`/v1/auth/login${query}`), { redirect: 'manual' });
  assert.equal(login.status, 302);
  const authorize = new URL(login.headers.get('Location') ?? '');
  assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'app-client-id');
  assert.equal(authorize.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  seen.challenge = authorize.searchParams.get('code_challenge') ?? '';

  const cookie = login.headers.getSetCookie()[0] ?? '';
  assert.match(cookie, /^__Host-.*; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  const state = changed.state || (authorize.searchParams.get('state') ?? '');

  const callback = await fetch(server.url(`/v1/auth/callback/github?${new URLSearchParams({ code, state })}`), {
    redirect: 'manual',
    headers: { Cookie: cookie.split(';')[0] ?? '' },
  });

  assert.equal(callback.headers.get('Cache-Control'), 'no-store');

  return callback;
}

const list = (server: TestServer, token: string) =>
  fetch(server.url('/v1/environments'), { headers: { Authorization: `Bearer ${token}` } });

const appQuery = (challenge: string, redirect = APP_REDIRECT_URI) =>
  '?' + new URLSearchParams({ redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256' });

test('a server on localhost, without https, sets a cookie Safari takes', async () => {
  await using server = await testServer({ APP_URL: 'http://localhost:8787' });

  const login = await fetch(server.url('/v1/auth/login'), { redirect: 'manual' });
  assert.match(login.headers.getSetCookie()[0] ?? '', /^cloud-swe-sign-in=.*; Path=\/; HttpOnly; SameSite=Lax$/);
});

test('only the allowed GitHub account can sign in and reach the API', async () => {
  const account = github();
  await using server = await testServer({}, account.answer);

  const intruder = await signIn(server, account, 'intruder');
  assert.deepEqual(await refusal(intruder), { status: 401, code: 'unauthorized' });

  const shown = await signIn(server, account, 'octo');
  assert.equal(shown.status, 200);
  const { token } = AuthToken.parse(await shown.json());
  // The credit on commits is GitHub's noreply address, and GitHub's own token is forgotten.
  const known = await fetch(server.url('/v1/account'), { headers: { Authorization: `Bearer ${token}` } });
  const { github: shownAs } = Account.parse(await known.json());
  assert.deepEqual([shownAs.login, shownAs.name], ['octo', 'Octo Cat']);
  const email = '42+octo@users.noreply.github.com';
  assert.equal(server.services().credentials.githubIdentity()?.email, email);
  const stored = await storedText(server.dataDir);
  assert.ok(stored.includes(email));
  assert.equal(stored.includes('user-octo'), false);
  const { token: revocable } = AuthToken.parse(await (await signIn(server, account, 'octo')).json());

  // GitHub's answer counts only for the sign-in this browser started, and only while GitHub takes the code.
  assert.equal((await signIn(server, account, 'octo', '', { state: 'forged' })).status, 401);
  assert.equal((await signIn(server, account, 'spent')).status, 401);
  const bare = await fetch(server.url('/v1/auth/callback/github?code=octo&state=x'));
  assert.equal(bare.status, 401);
  const declined = await fetch(server.url('/v1/auth/callback/github?error=access_denied'));
  assert.equal(declined.status, 401);

  const before = account.seen.exchanges;
  const limited = await signIn(server, account, 'limited');
  assert.deepEqual(await refusal(limited), { status: 503, code: 'github_unavailable' });
  assert.equal(account.seen.exchanges - before, 1, 'a refused exchange is not retried');

  assert.equal((await list(server, token)).status, 200);
  assert.equal((await list(server, 'nope')).status, 401);
  const unsigned = await fetch(server.url('/v1/environments'));
  assert.deepEqual(await refusal(unsigned), { status: 401, code: 'unauthorized' });
  assert.equal((await fetch(server.url('/v1/nothing'))).status, 401, 'an unknown path tells a stranger nothing');

  // Sign-out revokes that session; the other outlives a restart, but not a change of the allowed account.
  const signOut = await fetch(server.url('/v1/auth/sign-out'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${revocable}` },
  });

  assert.equal(signOut.status, 204);
  assert.equal((await list(server, revocable)).status, 401);
  await server.restart();
  assert.equal((await list(server, token)).status, 200);
  await server.restart({ GITHUB_ALLOWED_USER_ID: '43' });
  assert.equal((await list(server, token)).status, 401);
});

test('a session lasts 30 days from its last use', async () => {
  await using server = await testServer();
  const { sql } = server.services().db;
  const day = 86_400_000;
  const expiry = () => sql.query<{ expires_at: number }, []>('SELECT expires_at FROM auth_sessions').get()?.expires_at;

  sql.query('UPDATE auth_sessions SET expires_at = ?').run(Date.now() + day);
  assert.equal((await list(server, clientToken)).status, 200);
  assert.ok((expiry() ?? 0) > Date.now() + 29 * day, 'using a session renews it');

  sql.query('UPDATE auth_sessions SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await list(server, clientToken)).status, 401);
});

test('the app signs in with PKCE, one exchange per code', async () => {
  const account = github();
  await using server = await testServer({}, account.answer);

  const exchange = (code: string, codeVerifier: string) =>
    fetch(server.url('/v1/auth/exchange'), { method: 'POST', body: JSON.stringify({ code, codeVerifier }) });

  const { verifier, challenge } = pkce();

  /** Signs the app in; returns the code the server sent to it. */
  const appCode = async () => {
    const sent = await signIn(server, account, 'octo', appQuery(challenge));
    assert.equal(sent.status, 302);
    const location = new URL(sent.headers.get('Location') ?? '');
    assert.equal(location.protocol + location.pathname, APP_REDIRECT_URI);
    const code = location.searchParams.get('code') ?? '';
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);

    return code;
  };

  // Refused before anything goes to GitHub.
  const elsewhere = await fetch(server.url(`/v1/auth/login${appQuery(challenge, 'evil:/sign-in')}`), {
    redirect: 'manual',
  });

  assert.equal(elsewhere.headers.get('Location'), null);
  assert.deepEqual(await refusal(elsewhere), { status: 400, code: 'invalid_redirect' });
  const plain = await fetch(server.url(`/v1/auth/login${appQuery(challenge).replace('S256', 'plain')}`));
  assert.deepEqual(await refusal(plain), { status: 400, code: 'invalid_request' });

  // A wrong verifier is refused and spends the code; an unknown code looks the same.
  const guessed = await appCode();
  assert.deepEqual(await refusal(await exchange(guessed, pkce().verifier)), {
    status: 400,
    code: 'invalid_sign_in_code',
  });
  assert.deepEqual(await refusal(await exchange(guessed, verifier)), { status: 400, code: 'invalid_sign_in_code' });
  assert.deepEqual(await refusal(await exchange(pkce().verifier, verifier)), {
    status: 400,
    code: 'invalid_sign_in_code',
  });
  const malformed = await fetch(server.url('/v1/auth/exchange'), { method: 'POST', body: 'not json' });
  assert.deepEqual(await refusal(malformed), { status: 400, code: 'invalid_request' });

  const code = await appCode();
  const both = await Promise.all([exchange(code, verifier), exchange(code, verifier)]);
  assert.deepEqual(both.map(({ status }) => status).toSorted(), [200, 400], 'two exchanges, one token');
  const traded = both.find(({ ok }) => ok);
  assert.equal(traded?.headers.get('Cache-Control'), 'no-store');
  const { token } = AuthToken.parse(await traded?.json());
  assert.equal((await list(server, token)).status, 200);

  const intruder = await signIn(server, account, 'intruder', appQuery(challenge));
  assert.equal(intruder.status, 401);
  assert.equal(intruder.headers.get('Location'), null);

  // A code is refused once it is too old.
  const late = await appCode();
  server
    .services()
    .db.sql.query('UPDATE sign_in_codes SET expires_at = ?')
    .run(Date.now() - 1);
  assert.deepEqual(await refusal(await exchange(late, verifier)), { status: 400, code: 'invalid_sign_in_code' });

  // Neither a token nor an unused code is stored as it is.
  const unused = await appCode();
  const stored = await storedText(server.dataDir);
  assert.ok(stored.includes(challenge), 'the scan reads the stored rows');

  for (const secret of [token, clientToken, unused, 'user-octo']) {
    assert.equal(stored.includes(secret), false);
  }
});
