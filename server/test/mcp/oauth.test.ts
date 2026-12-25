import assert from 'node:assert/strict';
import test from 'node:test';

import { ListMcpServersResponse, McpTestResult } from '@cloud-swe/protocol/mcp';

import { McpSignIns } from '../../src/mcp/oauth.ts';
import { mcpRig, said } from '../support/mcp-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { callApi, printed, refusal, storedText, waitFor } from '../support/rig.ts';
import { testServer } from '../support/server.ts';

/** A server with an MCP server that wants a sign-in, and what a client does with it. */
async function signInRig() {
  const remote = mcpServer({ oauth: true });
  const server = await testServer({ APP_URL: 'http://127.0.0.1:1' });
  const api = (path: string, method = 'GET', body?: Parameters<typeof callApi>[3]) =>
    callApi(server.url('/'), `/v1/mcp/servers${path}`, method, body);
  const added = await api('/tracker', 'PUT', { url: remote.url });
  assert.equal(added.status, 200);

  const rig = {
    remote,
    server,
    api,
    test: async () => McpTestResult.parse(await (await api('/tracker/test', 'POST')).json()),
    view: async () => {
      const [view] = ListMcpServersResponse.parse(await (await api('')).json()).servers;
      assert.ok(view);

      return view;
    },
    /** Opens the provider's page and agrees. Gives the address the browser is sent back to. */
    agree: async () => {
      const started = await rig.test();
      assert.ok(started.status === 'sign_in');
      const page = await fetch(started.url, { redirect: 'manual' });
      const back = new URL(page.headers.get('location') ?? '');
      assert.equal(back.origin, 'http://127.0.0.1:1');

      return server.url(back.pathname + back.search);
    },
    async [Symbol.asyncDispose]() {
      await server[Symbol.asyncDispose]();
      await remote[Symbol.asyncDispose]();
    },
  };

  return rig;
}

test('a person signs in on the page of the provider, and the server keeps the grant sealed', async () => {
  await using rig = await signInRig();

  const logged = await printed(async () => {
    const back = await rig.agree();
    assert.equal((await rig.view()).auth, 'none');
    const page = await fetch(back);
    assert.deepEqual([page.status, await page.text()], [200, 'Signed in to tracker. You can close this page.']);
    assert.deepEqual(await rig.test(), { status: 'connected', tools: 8 });
    const { auth, tools } = await rig.view();
    assert.deepEqual([auth, tools], ['oauth', 8]);
    // One answer counts once.
    assert.deepEqual(await refusal(await fetch(back)), { status: 400, code: 'invalid_sign_in_code' });
  });

  const kept = (await storedText(rig.server.dataDir)) + logged + JSON.stringify(await rig.view());
  assert.equal(rig.remote.issued.length, 3);
  assert.ok(kept.includes('create_issue'), 'the database was read');
  for (const token of rig.remote.issued) assert.ok(!kept.includes(token), 'a token was kept in the clear');

  // The grant is there after a restart.
  await rig.server.restart();
  assert.deepEqual(await rig.test(), { status: 'connected', tools: 8 });
});

test('an answer that no sign-in waits for is refused, and spends none', async () => {
  await using rig = await signInRig();
  const back = new URL(await rig.agree());

  const forged = async (change: (url: URL) => void) => {
    const url = new URL(back);
    change(url);

    return refusal(await fetch(url));
  };

  const refused = { status: 400, code: 'invalid_sign_in_code' };
  assert.deepEqual(await forged((url) => url.searchParams.set('state', 'x'.repeat(43))), refused);
  assert.deepEqual(await forged((url) => url.searchParams.delete('state')), refused);
  assert.deepEqual(await forged((url) => (url.search = '?error=access_denied&state=x')), refused);
  assert.deepEqual(await forged((url) => (url.pathname = '/v1/mcp/servers/other/callback')), refused);
  assert.equal((await fetch(back)).status, 200);
});

test('a server added again under the same name has no part in the sign-in of the old one', async () => {
  await using rig = await signInRig();
  const back = await rig.agree();
  await rig.api('/tracker', 'PUT', { url: rig.remote.url });
  assert.deepEqual(await refusal(await fetch(back)), { status: 400, code: 'invalid_sign_in_code' });
  assert.equal((await rig.view()).auth, 'none');
});

test('tokens that ran out are refreshed once for all calls, and a refused refresh asks for the person', async () => {
  await using rig = await signInRig();
  await fetch(await rig.agree());
  const { mcp } = rig.server.services();
  const server = mcp.servers.named('tracker');
  assert.ok(server);
  const { signal } = new AbortController();
  const echo = await mcp.tool(server, 'echo', signal);
  assert.ok(echo);
  const calls = () => Promise.all(['a', 'b', 'c'].map((text) => mcp.call(server.id, echo, { text }, signal)));

  rig.remote.expire();
  const answers = await calls();
  assert.deepEqual(
    answers.map(({ isError }) => isError ?? false),
    [false, false, false],
  );
  assert.equal(rig.remote.refreshes(), 1);

  // The provider has a hiccup, which ends no sign-in.
  rig.remote.expire();
  rig.remote.breakTokens(true);
  await assert.rejects(calls(), /could not be renewed just now/);
  rig.remote.breakTokens(false);
  assert.equal((await calls()).length, 3);

  rig.remote.expire(true);
  await assert.rejects(calls(), /The user has to sign in to it first/);
  await waitFor(
    async () => (await rig.view()).auth,
    (auth) => auth === 'none',
  );
  assert.equal((await rig.test()).status, 'sign_in');
});

test('a request refused with an old token has the new one used, not refreshed', async () => {
  await using rig = await signInRig();
  await fetch(await rig.agree());
  const { env, mcp } = rig.server.services();
  const server = mcp.servers.named('tracker');
  assert.ok(server?.grant?.tokens);
  const { fetch: request, authProvider } = new McpSignIns(env, mcp.servers).connection(server.id, 'tracker');
  const serverUrl = new URL(rig.remote.url);
  const response = await request(serverUrl, { method: 'POST', headers: { Authorization: 'Bearer the-one-before' } });
  assert.equal(response.status, 401);
  await authProvider.onUnauthorized?.({ response, serverUrl, fetchFn: fetch });
  assert.equal(rig.remote.refreshes(), 0);
});

test('the agent is told of a sign-in that is missing, and starts none', async () => {
  await using remote = mcpServer({ oauth: true });
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  assert.match(
    said(await rig.use('tracker', 'echo', { text: 'a' })),
    /has to sign in to it first.*The tool was not run/,
  );
  assert.match(await rig.search({ query: 'echo' }), /tracker: its tools can't be listed\. The user has to sign in/);
  assert.ok(!remote.requests.some((request) => /register|authorize/.test(request)));
});
