import assert from 'node:assert/strict';
import test from 'node:test';

import { MCP_LIMITS, McpServerConfig, McpServerName, McpTestResult } from '../src/mcp.ts';

const http = (url: string, headers = {}) => McpServerConfig.safeParse({ url, headers }).success;

test('a server is reached over https, or on the same machine, with no key in its address', () => {
  for (const url of ['https://mcp.example.com/mcp', 'http://localhost:3000/mcp', 'http://127.0.0.1:3000'])
    assert.ok(http(url), url);

  for (const url of [
    'http://mcp.example.com/mcp',
    'http://localhost.example.com',
    'http://10.0.0.1/mcp',
    'https://user:key@mcp.example.com',
    'file:///etc/passwd',
    'mcp.example.com',
    '',
  ])
    assert.equal(http(url), false, url);
});

test('a header holds one line of plain characters', () => {
  assert.ok(http('https://mcp.example.com', { Authorization: 'Bearer abc.def-123' }));

  for (const headers of [
    { Authorization: 'Bearer a\r\nX-Other: b' },
    { Authorization: '' },
    { Authorization: ' padded ' },
    { Authorization: 'kéy' },
    { 'Bad Name': 'x' },
    { Authorization: 'x'.repeat(MCP_LIMITS.valueLength + 1) },
  ])
    assert.equal(http('https://mcp.example.com', headers), false, JSON.stringify(headers));
});

test('server names are short lowercase slugs', () => {
  for (const name of ['linear', 'my-notes-2']) assert.ok(McpServerName.safeParse(name).success, name);

  for (const name of ['', 'Linear', '-a', 'a_b', 'a/b', 'a'.repeat(41)])
    assert.equal(McpServerName.safeParse(name).success, false, name);
});

test("a provider's page may have a longer address than a server", () => {
  const url = `https://mcp.example.com/authorize?scope=${'a'.repeat(5000)}`;
  assert.ok(McpTestResult.safeParse({ status: 'sign_in', url }).success);
  assert.equal(http(url), false);
});
