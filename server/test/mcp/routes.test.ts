import assert from 'node:assert/strict';
import test from 'node:test';

import { ListMcpServersResponse, MCP_LIMITS, McpServerView, McpTestResult } from '@cloud-swe/protocol/mcp';

import { mcpServer } from '../support/mcp-server.ts';
import { callApi, printed, refusal, storedText } from '../support/rig.ts';
import { testServer } from '../support/server.ts';

const KEY = 'planted-mcp-server-key';
const missing = { status: 404, code: 'mcp_server_not_found' };
const withKey = (url: string) => ({ url, headers: { 'X-Api-Key': KEY } });

test('servers are added, listed, replaced and removed, and what they were given never comes back', async () => {
  await using server = await testServer();
  const said: string[] = [];

  const api = async (path: string, method = 'GET', body?: Parameters<typeof callApi>[3]) => {
    const response = await callApi(server.url('/'), `/v1/mcp/servers${path}`, method, body);
    said.push(await response.clone().text());
    assert.equal(response.headers.get('cache-control'), 'no-store');

    return response;
  };

  const view = async (response: Response) => {
    assert.equal(response.status, 200);

    return McpServerView.parse(await response.json());
  };

  const { updatedAt: _, ...added } = await view(
    await api('/tracker', 'PUT', withKey(`https://mcp.example.com/${KEY}/mcp?key=${KEY}`)),
  );

  assert.deepEqual(added, {
    name: 'tracker',
    origin: 'https://mcp.example.com',
    auth: 'key',
    tools: null,
  });

  assert.equal((await view(await api('/notes', 'PUT', withKey('http://localhost:3000')))).auth, 'key');
  const { servers } = ListMcpServersResponse.parse(await (await api('')).json());
  assert.deepEqual(
    servers.map(({ name }) => name),
    ['notes', 'tracker'],
  );

  assert.equal((await view(await api('/notes', 'PUT', { url: 'http://localhost:3000' }))).auth, 'none');
  assert.equal((await api('/notes', 'DELETE')).status, 204);

  for (const [path, method] of [
    ['/notes', 'DELETE'],
    ['/notes/test', 'POST'],
  ] as const)
    assert.deepEqual(await refusal(await api(path, method)), missing, `${method} ${path}`);

  const invalid = { status: 400, code: 'invalid_request' };
  assert.deepEqual(await refusal(await api('/Bad_Name', 'PUT', withKey('https://mcp.example.com'))), invalid);
  assert.deepEqual(await refusal(await api('/plain', 'PUT', withKey('http://mcp.example.com'))), invalid);

  const stored = await storedText(server.dataDir);
  assert.ok(stored.includes('tracker'), 'the database was read');
  for (const text of [...said, stored]) assert.ok(!text.includes(KEY));
});

test('every route but the callback of a sign-in needs the client to be signed in', async () => {
  await using server = await testServer();

  for (const [method, path] of [
    ['GET', ''],
    ['GET', '/a'],
    ['PUT', '/a'],
    ['PATCH', '/a'],
    ['DELETE', '/a'],
    ['POST', '/a/test'],
  ] as const)
    assert.equal((await fetch(server.url(`/v1/mcp/servers${path}`), { method })).status, 401, `${method} ${path}`);

  assert.equal((await fetch(server.url('/v1/mcp/servers/a/callback'))).status, 400);
});

test('there can be only so many servers, and one of them can still be replaced', async () => {
  await using server = await testServer();
  const put = (name: string) =>
    callApi(server.url('/'), `/v1/mcp/servers/${name}`, 'PUT', withKey('https://mcp.example.com'));
  for (let index = 0; index < MCP_LIMITS.servers; index++) assert.equal((await put(`s${index}`)).status, 200);
  assert.deepEqual(await refusal(await put('over')), { status: 409, code: 'mcp_server_limit' });
  assert.equal((await put('s0')).status, 200);
});

test('a test connects and counts the tools, or says in our words what is wrong', async () => {
  await using remote = mcpServer({ key: KEY });
  await using server = await testServer();
  const call = (path: string, method: string, body?: Parameters<typeof callApi>[3]) =>
    callApi(server.url('/'), `/v1/mcp/servers/tracker${path}`, method, body);
  const tested = async () => McpTestResult.parse(await (await call('/test', 'POST')).json());

  const logged = await printed(async () => {
    await call('', 'PUT', withKey(remote.url));
    assert.deepEqual(await tested(), { status: 'connected', tools: 8 });
    remote.refuse(500);
    assert.deepEqual(await tested(), { status: 'failed', message: 'It answered HTTP 500.' });
    remote.refuse(0);
    await call('', 'PUT', { url: remote.url });
    const refused = await tested();
    assert.ok(refused.status === 'failed');
    assert.match(refused.message, /wants a sign-in, but none could be started/);
  }, /MCP sign-in could not start/);

  assert.ok(!logged.includes(KEY));
});
