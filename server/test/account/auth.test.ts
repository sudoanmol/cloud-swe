import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { Account } from '@cloud-swe/protocol/account';
import { AuthToken } from '@cloud-swe/protocol/credentials';
import { LIVE_CLOSED } from '@cloud-swe/protocol/live';

import { liveSocket } from '../support/live-client.ts';
import { refusal, storedText } from '../support/rig.ts';
import { type TestServer, testServer, token as clientToken } from '../support/server.ts';

const CALLBACK = 'https://cloud-swe.test/v1/auth/callback/github';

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
async function signIn(server: TestServer, { seen }: GitHub, code: string, { state = '', show = '?show=token' } = {}) {
  const login = await fetch(server.url(`/v1/auth/login${show}`), { redirect: 'manual' });
  assert.equal(login.status, 302);
  const authorize = new URL(login.headers.get('Location') ?? '');
  assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'app-client-id');
  assert.equal(authorize.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  seen.challenge = authorize.searchParams.get('code_challenge') ?? '';

  const cookie = login.headers.getSetCookie()[0] ?? '';
  assert.match(cookie, /^__Host-.*; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);
  const answer = new URLSearchParams({ code, state: state || (authorize.searchParams.get('state') ?? '') });

  const callback = await fetch(server.url(`/v1/auth/callback/github?${answer}`), {
    redirect: 'manual',
    headers: { Cookie: cookie.split(';')[0] ?? '' },
  });

  assert.equal(callback.headers.get('Cache-Control'), 'no-store');

  return callback;
}

const list = (server: TestServer, token: string) =>
  fetch(server.url('/v1/environments'), { headers: { Authorization: `Bearer ${token}` } });

test('a server on localhost, without https, sets a cookie Safari takes', async () => {
  await using server = await testServer({ APP_URL: 'http://localhost:8787' });

  const login = await fetch(server.url('/v1/auth/login'), { redirect: 'manual' });
  assert.match(
    login.headers.getSetCookie()[0] ?? '',
    /^cloud-swe-sign-in=.*; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/,
  );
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

  for (const secret of [token, clientToken, 'user-octo']) assert.equal(stored.includes(secret), false);
  const { token: revocable } = AuthToken.parse(await (await signIn(server, account, 'octo')).json());

  // GitHub's answer counts only for the sign-in this browser started, and only while GitHub takes the code.
  assert.equal((await signIn(server, account, 'octo', { state: 'forged' })).status, 401);
  assert.equal((await signIn(server, account, 'spent')).status, 401);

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

test('a browser that could not sign in is back in the app, which is told why', async () => {
  const account = github();
  await using server = await testServer({}, account.answer);
  const from = (code: string, state?: string) => signIn(server, account, code, { show: '', state });
  const open = (query: string) => fetch(server.url(`/v1/auth/callback/github?${query}`), { redirect: 'manual' });

  const outcomes = {
    refused: [await from('intruder')],
    expired: [await from('octo', 'forged'), await from('spent'), await open('code=octo&state=x'), await open('')],
    unavailable: [await from('limited')],
    cancelled: [await open('error=access_denied')],
  };

  for (const [outcome, answers] of Object.entries(outcomes)) {
    for (const answer of answers) {
      assert.deepEqual([answer.status, answer.headers.get('Location')], [302, `/?sign-in=${outcome}`]);
      assert.equal(answer.headers.getSetCookie().join().includes('cloud-swe-session'), false);
    }
  }
});

test('a browser is signed in by a cookie, which counts only from our own page', async () => {
  const account = github();
  await using server = await testServer({}, account.answer);
  const back = await signIn(server, account, 'octo', { show: '' });
  assert.deepEqual([back.status, back.headers.get('Location'), await back.text()], [302, '/?sign-in=done', '']);
  const set = back.headers.getSetCookie().find((cookie) => cookie.startsWith('__Host-cloud-swe-session='));
  assert.match(set ?? '', /^[^=]+=[\w-]{43}; Path=\/; Max-Age=34560000; Secure; HttpOnly; SameSite=Lax$/);
  const Cookie = set?.split(';')[0] ?? '';
  const send = (
    path: string,
    { headers, ...init }: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) => fetch(server.url(path), { ...init, headers: { Cookie, ...headers } });

  assert.equal((await send('/v1/environments')).status, 200);
  const signOut = { method: 'POST', headers: { Origin: 'https://evil.test' } };

  const elsewhere: Record<string, string>[] = [{}, { Origin: 'https://evil.test' }];

  for (const headers of elsewhere) {
    const refused = await send('/v1/sessions', { method: 'POST', headers, body: '{}' });
    assert.deepEqual(await refusal(refused), { status: 401, code: 'unauthorized' });
    const socket = await liveSocket(server.url('/'), { Cookie, ...headers });
    assert.equal(await socket.closed(), LIVE_CLOSED.signedOut);
  }

  assert.deepEqual((await send('/v1/auth/sign-out', signOut)).headers.getSetCookie(), []);
  const Origin = 'https://cloud-swe.test';
  const taken = await send('/v1/sessions', { method: 'POST', headers: { Origin }, body: '{}' });
  assert.deepEqual(await refusal(taken), { status: 400, code: 'invalid_request' });
  const socket = await liveSocket(server.url('/'), { Cookie, Origin });
  socket.follow({ kind: 'sessions' });
  assert.equal((await socket.read()).kind, 'sessions');
  socket.close();

  const signedOut = await send('/v1/auth/sign-out', { method: 'POST', headers: { Origin } });
  assert.match(signedOut.headers.getSetCookie()[0] ?? '', /^__Host-cloud-swe-session=; Path=\/; Max-Age=0; Secure;/);
  assert.equal((await send('/v1/environments')).status, 401);
});

test('a session lasts 30 days from its last use', async () => {
  await using server = await testServer();
  const { sql } = server.services().db;
  const day = 86_400_000;
  const expiry = () => sql.query<{ expires_at: number }, []>('SELECT expires_at FROM auth_sessions').get()?.expires_at;

  // oxlint-disable-next-line tests/no-wall-clock -- writes expiry relative to the live server's real clock.
  sql.query('UPDATE auth_sessions SET expires_at = ?').run(Date.now() + day);
  assert.equal((await list(server, clientToken)).status, 200);
  // oxlint-disable-next-line tests/no-wall-clock -- verifies renewal relative to the live server's real clock.
  assert.ok((expiry() ?? 0) > Date.now() + 29 * day, 'using a session renews it');

  // oxlint-disable-next-line tests/no-wall-clock -- sets session expired against the live server's real clock.
  sql.query('UPDATE auth_sessions SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await list(server, clientToken)).status, 401);
});
