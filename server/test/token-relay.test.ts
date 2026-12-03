/**
 * Path: server/test/token-relay.test.ts
 * Used by: pnpm test.
 * Purpose: The sign-in token relay passes only a keyed code exchange to GitHub, unchanged both ways, and logs no secret.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { RELAY_PATH, relayHandler } from '../relay/github-token.ts';

const KEY = 'relay-key-relay-key-relay-key-relay-key';
const FORM = 'grant_type=authorization_code&code=the-code&client_id=id&client_secret=the-client-secret';

type Sent = { url: string; headers: Headers; body: string };

/** Runs the relay on a free port with `github` standing in for github.com. */
async function relay(github: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];

  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const entry = { url: request.url, headers: request.headers, body: await request.text() };
    sent.push(entry);

    return github(entry);
  };

  const server = createServer(relayHandler(KEY, send));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // SAFETY: a server listening on a TCP port reports an AddressInfo, not a pipe name.
  const { port } = server.address() as AddressInfo;

  const post = (
    body: string,
    headers: Record<string, string> = { Authorization: `Bearer ${KEY}` },
    path = RELAY_PATH,
  ) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body });

  return { sent, post, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('the relay forwards a keyed exchange to GitHub and returns its answer unchanged', async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => lines.push(line);

  const { sent, post, close } = await relay(
    () =>
      new Response('{"access_token":"the-user-token","token_type":"bearer"}', {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
  );

  try {
    const answer = await post(FORM, { Authorization: `Bearer ${KEY}`, 'X-Extra': 'not forwarded' });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('Cache-Control'), 'no-store');
    assert.equal(await answer.text(), '{"access_token":"the-user-token","token_type":"bearer"}');

    assert.equal(sent.length, 1);
    const [forwarded] = sent;
    assert.equal(forwarded?.url, 'https://github.com/login/oauth/access_token');
    assert.equal(forwarded?.body, FORM);
    assert.equal(forwarded?.headers.get('Accept'), 'application/json');
    assert.equal(forwarded?.headers.get('Authorization'), null, "the relay's key never reaches GitHub");
    assert.equal(forwarded?.headers.get('X-Extra'), null);
  } finally {
    console.log = log;
    await close();
  }

  // The positive control: the relay does log each exchange, just nothing secret in it.
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /"status":200/);

  for (const secret of [KEY, 'the-code', 'the-client-secret', 'the-user-token']) {
    assert.equal(lines.join('\n').includes(secret), false, secret);
  }
});

test("the relay passes GitHub's refusal on as it is, and answers 502 when GitHub can't be reached", async () => {
  let reachable = true;
  const log = console.log;
  console.log = () => undefined;

  const { post, close } = await relay(() => {
    if (!reachable) throw new TypeError('fetch failed');

    return new Response('Access to this site has been restricted.', {
      status: 429,
      headers: { 'Content-Type': 'text/html' },
    });
  });

  try {
    const refused = await post(FORM);
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('Content-Type'), 'text/html');
    assert.equal(await refused.text(), 'Access to this site has been restricted.');

    reachable = false;
    assert.equal((await post(FORM)).status, 502);
  } finally {
    console.log = log;
    await close();
  }
});

test('the relay sends nothing to GitHub without the key, on another path or past its size limit', async () => {
  const { sent, post, close } = await relay(() => new Response('{}'));

  try {
    assert.equal((await post(FORM, {})).status, 401);
    assert.equal((await post(FORM, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await post(FORM, { Authorization: KEY })).status, 401);
    assert.equal((await post(FORM, { Authorization: `Bearer ${KEY}` }, '/login/oauth/authorize')).status, 404);
    assert.equal((await post(FORM, { Authorization: `Bearer ${KEY}` }, `${RELAY_PATH}?x=1`)).status, 404);
    assert.equal((await post('a'.repeat(17 * 1024))).status, 413);
    assert.equal(sent.length, 0);
  } finally {
    await close();
  }
});
