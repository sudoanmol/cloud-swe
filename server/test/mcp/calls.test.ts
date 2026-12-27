import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { fakeSession, storedSession } from '../support/fakes.ts';
import { mcpRig, said } from '../support/mcp-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { ORDERS, report } from '../support/mcp-tools.ts';
import { call, waitFor } from '../support/rig.ts';

const KEY = 'planted-mcp-server-key';

test('a tool of a server is found and run, with a key in a header', async () => {
  await using remote = mcpServer({ key: KEY });
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url, headers: { 'X-Api-Key': KEY } });
  assert.deepEqual(remote.requests, [], 'nothing is connected to before it is used');

  const found = await rig.search({ query: 'create issue' });
  assert.match(found, /"server":"tracker","name":"create_issue".*"inputSchema":.*"What it is about\."/);

  // The server puts its key in this one's description.
  assert.match(await rig.search({ query: 'echo' }), /Repeats a text\. \[redacted\]/);

  // A number in quotes is repaired, as for the agent's own tools.
  const made = await rig.use('tracker', 'create_issue', { title: 'Fix login', priority: '2' });
  assert.deepEqual([said(made), made.isError], ['Created "Fix login"', false]);
  assert.deepEqual(remote.ran, ['create_issue Fix login number 2']);
});

test('arguments that break the schema are refused here, with what is wrong', async () => {
  await using remote = mcpServer();
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  const refused = await rig.use('tracker', 'create_issue', { priority: 9 });
  assert.ok(refused.isError);
  assert.match(said(refused), /Validation failed[^]*title[^]*priority/);
  assert.deepEqual(remote.ran, []);
});

test("a schema's patterns and references are left to its server", async () => {
  await using remote = mcpServer();
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  // Each definition refers to the one before it twice.
  const ref = (n: number) => ({ $ref: `#/$defs/d${n}` });
  const defs = Array.from({ length: 30 }, (_, n) => [`d${n + 1}`, { allOf: [ref(n), ref(n)] }]);
  const slow = { type: 'string', pattern: '^(.|.)*\u0001$', allOf: [ref(30)] };
  const inputSchema = {
    type: 'object',
    properties: { text: slow },
    required: ['text'],
    $defs: { d0: { minLength: 1 }, ...Object.fromEntries(defs) },
  };
  rig.mcp.servers.saveTools(rig.mcp.servers.idOf('tracker') ?? '', [{ name: 'echo', description: '', inputSchema }]);
  const words = 'how do I list the open issues of a project';
  const start = performance.now();
  assert.equal(said(await rig.use('tracker', 'echo', { text: words })), `${words}: no secret`);
  assert.ok(performance.now() - start < 1000);
  assert.match(said(await rig.use('tracker', 'echo')), /Validation failed[^]*text/);
});

test('a redirect to another address is not followed, so no key goes there', async () => {
  const arrived: string[] = [];
  using other = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      arrived.push(request.url);

      return new Response();
    },
  });
  using server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => Response.redirect(`http://127.0.0.1:${other.port}/mcp`, 307),
  });
  await using rig = mcpRig();
  rig.put('tracker', { url: `http://127.0.0.1:${server.port}/mcp`, headers: { 'X-Api-Key': KEY } });
  const refused = await rig.use('tracker', 'echo');
  assert.equal(said(refused), 'tracker: It answered HTTP 307. The tool was not run.');
  assert.deepEqual(arrived, []);
});

test('unknown servers and tools are named as such', async () => {
  await using remote = mcpServer();
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  assert.match(said(await rig.use('nope', 'echo')), /No MCP server is called nope\. There are: tracker\./);
  assert.match(said(await rig.use('tracker', 'nope')), /tracker has no tool called nope/);
});

test("a tool's own failure is an answer, an image stays an image, and orders stay data", async () => {
  await using remote = mcpServer();
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  const failed = await rig.use('tracker', 'fail');
  assert.deepEqual([said(failed), failed.isError], ['The project is locked.', true]);
  const picture = await rig.use('tracker', 'picture');
  assert.deepEqual(
    picture.content.map((block) => (block.type === 'image' ? block.mimeType : block.text)),
    ['(no text)', 'image/png'],
  );
  assert.equal(said(await rig.use('tracker', 'orders')), ORDERS);
});

test('a long answer comes as its start and end, and the rest can be read by its chat alone', async () => {
  await using remote = mcpServer();
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  const first = await rig.use('tracker', 'report');
  assert.deepEqual(first.diagnostics, [], 'the harness cut it again');
  const answer = said(first);
  assert.ok(Buffer.byteLength(answer) < 15 * 1024);
  assert.ok(answer.startsWith('line 0 of') && answer.endsWith('line 5999 of the répört'));
  const next = /\{"read":\{"id":(\d+),"offset":(\d+)\}\}/.exec(answer);
  assert.ok(next);
  const id = Number(next[1]);
  let offset = Number(next[2]);
  let whole = report.slice(0, offset);

  const read = (from: number, chat = rig.store) =>
    rig.run(call('tool_call', { read: { id, offset: from } }), undefined, chat);

  for (let parts = 0; offset < report.length; parts++) {
    assert.ok(parts < 50);
    const part = said(await read(offset));
    const [, text = '', end = ''] = /^([^]*)\n\n\[Characters \d+ to (\d+) of \d+\. .*\]$/.exec(part) ?? [];
    // The newline between two parts is in neither.
    whole += text.padEnd(Number(end) - offset, '\n');
    offset = Number(end);
  }

  assert.equal(whole, report);
  assert.deepEqual(remote.ran, ['report'], 'reading on runs nothing');
  assert.match(said(await rig.run(call('tool_call', { server: 'tracker' }))), /Give `tool`, and `server`/);
  const other = storedSession(fakeSession(), rig.db);
  assert.match(said(await read(0, other)), /This chat has no stored answer/);

  const stored = () => rig.db.sql.query('SELECT id FROM mcp_answers').all().length;
  assert.equal(stored(), 1);
  for (let more = 0; more < 20; more++) await rig.use('tracker', 'report');
  assert.equal(stored(), 20);
  assert.match(said(await read(0)), /no stored answer .* keeps the newest 20/);
  rig.db.sql.query('DELETE FROM sessions WHERE id = ?').run(rig.store.id);
  assert.equal(stored(), 0);
});

test('one long line and one that starts with an empty line can be read to the end too', async () => {
  await using rig = mcpRig();
  const texts = [`{"a":"${'é'.repeat(20_000)}"}`, `\n${'x'.repeat(40_000)}\n\n${'y\n'.repeat(5000)}`];

  for (const text of texts) {
    const { lastInsertRowid } = rig.db.sql
      .query('INSERT INTO mcp_answers (session_id, text) VALUES (?, ?)')
      .run(rig.store.id, text);
    let offset = 0;
    let parts = 0;

    while (offset < text.length) {
      const read = { id: Number(lastInsertRowid), offset };
      const part = said(await rig.run(call('tool_call', { server: '', tool: '', read })));
      const end = Number(/\[Characters \d+ to (\d+) of/.exec(part)?.[1]);
      assert.ok(end > offset, 'it goes on');
      assert.ok(part.startsWith(text.slice(offset, end).replace(/\n$/, '')));
      offset = end;
      assert.ok(++parts < 50);
    }
  }
});

test('stopping a run stops the call on the server', async () => {
  await using remote = mcpServer();
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url });
  const stop = new AbortController();
  const called = rig.use('tracker', 'wait', {}, stop.signal);
  await waitFor(() => remote.ran.includes('wait'), Boolean);
  stop.abort();
  assert.ok((await called).isError);
  await waitFor(() => remote.aborted.includes('wait'), Boolean);
  // The connection is as good as before.
  assert.ok(!(await rig.use('tracker', 'create_issue', { title: 'Next' })).isError);
});

test('a call that takes too long ends, and says that it may have run', async () => {
  await using remote = mcpServer();
  await using rig = mcpRig({ MCP_CALL_MS: '300' });
  rig.put('tracker', { url: remote.url });
  const late = await rig.use('tracker', 'wait');
  assert.ok(late.isError);
  assert.match(said(late), /tracker: It didn't answer in time\. The tool may have run/);
  assert.deepEqual(remote.ran, ['wait'], 'it is not sent again');
});

test('a server that is down or hangs is said to be, soon, and holds up no other', async () => {
  await using remote = mcpServer();
  await using hung = mcpServer();
  hung.hang();
  const gone = mcpServer();
  await gone[Symbol.asyncDispose]();
  await using rig = mcpRig({ MCP_CONNECT_MS: '500' });
  rig.put('works', { url: remote.url });
  rig.put('hangs', { url: hung.url });
  rig.put('down', { url: gone.url });

  const found = await rig.search({ query: 'create issue' });
  assert.match(found, /"name":"create_issue"/);
  assert.match(found, /hangs: its tools can't be listed\. It didn't answer in time\./);
  assert.match(found, /down: its tools can't be listed\. It can't be reached/);
  assert.match(said(await rig.use('down', 'echo')), /can't be reached.*The tool was not run\./);
  // A server that failed just now is not asked again at once.
  const asked = hung.requests.length;
  await rig.search({ query: 'create issue' });
  assert.equal(hung.requests.length, asked);
});

test('a server that went away after it was listed is connected to again once it is back', async () => {
  const before = mcpServer();
  await using rig = mcpRig({ MCP_CONNECT_MS: '1000' });
  rig.put('tracker', { url: before.url });
  assert.ok(!(await rig.use('tracker', 'echo', { text: 'a' })).isError);
  await before[Symbol.asyncDispose]();
  // First the connection breaks, then a new one can't be made.
  assert.match(said(await rig.use('tracker', 'echo', { text: 'b' })), /tracker: It can't be reached/);
  assert.match(said(await rig.use('tracker', 'echo', { text: 'c' })), /tracker: It can't be reached/);
  // What it offers is still known, and shown without waiting.
  assert.match(await rig.search({ query: 'create issue' }), /"name":"create_issue"/);
  await using _after = mcpServer({ port: before.port });
  assert.equal(said(await rig.use('tracker', 'echo', { text: 'd' })), 'd: no secret');
});

test('a search shows the tools a server had before without waiting for it', async () => {
  await using remote = mcpServer();
  await using rig = mcpRig({ MCP_CONNECT_MS: '20000' });
  rig.put('tracker', { url: remote.url });
  remote.hang();
  const known = [{ name: 'create_issue', description: 'Creates one.', inputSchema: {} }];
  rig.mcp.servers.saveTools(rig.mcp.servers.idOf('tracker') ?? '', known);
  const found = await Promise.race([rig.search({ query: 'issue' }), setTimeout(5000, 'waited')]);
  assert.match(found, /"name":"create_issue"/);
  // All the same it is asked for a new list.
  await waitFor(() => remote.requests.length > 0, Boolean);
});

test("a server's error is told by its status, never by its text", async () => {
  await using remote = mcpServer({ key: KEY });
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url, headers: { 'X-Api-Key': KEY } });
  assert.ok(!(await rig.use('tracker', 'echo', { text: 'a' })).isError);
  remote.refuse(500);
  assert.equal(
    said(await rig.use('tracker', 'echo', { text: 'b' })),
    'tracker: It answered HTTP 500. The tool may have run all the same. Check what it did before you call it again.',
  );
  remote.refuse(0);
  assert.ok(!(await rig.use('tracker', 'echo', { text: 'a' })).isError);
  remote.refuse(422);
  assert.equal(
    said(await rig.use('tracker', 'echo', { text: 'b' })),
    'tracker: It answered HTTP 422. The tool was not run.',
  );
});

test('an answer without an end is dropped, and a missing permission is said to be one', async () => {
  await using remote = mcpServer({ oauth: true });
  await using rig = mcpRig();
  rig.put('tracker', { url: remote.url, headers: { Authorization: `Bearer ${remote.grant()}` } });
  assert.ok(!(await rig.use('tracker', 'echo', { text: 'a' })).isError);
  assert.match(
    said(await rig.use('tracker', 'endless')),
    /tracker: (Its answer was over 32 MB|.*closed the connection).*The tool may have run/,
  );
  remote.forbid();
  assert.equal(
    said(await rig.use('tracker', 'echo', { text: 'b' })),
    'tracker: The sign-in to it lacks a permission that this needs. Tell the user. The tool was not run.',
  );
});

test('a changed configuration is used from the next call on', async () => {
  await using one = mcpServer({ key: KEY });
  await using rig = mcpRig();
  rig.put('tracker', { url: one.url, headers: { 'X-Api-Key': 'the-wrong-key' } });
  assert.match(said(await rig.use('tracker', 'echo', { text: 'a' })), /refused the key or the sign-in \(HTTP 401\)/);
  rig.put('tracker', { url: one.url, headers: { 'X-Api-Key': KEY } });
  assert.equal(said(await rig.use('tracker', 'echo', { text: 'a' })), 'a: [redacted]');
  assert.ok(rig.mcp.delete('tracker').ok);
  assert.match(said(await rig.use('tracker', 'echo', { text: 'a' })), /There are: none/);
});
