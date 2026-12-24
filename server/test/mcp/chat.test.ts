import assert from 'node:assert/strict';
import test from 'node:test';

import { readEnv } from '../../src/env.ts';
import { startTelemetry, stopTelemetry } from '../../src/telemetry.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { call, printed, storedText, waitFor } from '../support/rig.ts';
import { settings } from '../support/server.ts';

const KEY = 'planted-mcp-server-key';

const add = async (rig: Rig, url: string) => {
  const config = { url, headers: { 'X-Api-Key': KEY } };
  assert.equal((await rig.api('/v1/mcp/servers/tracker', config, 'PUT')).status, 200);
};

const use = (tool: string, args = {}) => call('mcp_call', { server: 'tracker', tool, arguments: args });
// With its description, so that an earlier call in the chat doesn't count.
const told = (rig: Rig) => rig.bodies.at(-1)?.match(/MCP servers are connected/g)?.length ?? 0;
const offered = (rig: Rig) => /"name":"mcp_(search|call)","description"/.test(rig.bodies.at(-1) ?? '');

test('a chat has the two tools and the catalog while there is a server, also one that was open before', async () => {
  await using remote = mcpServer({ key: KEY });
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  await rig.run(id, 'before');
  assert.deepEqual([offered(rig), told(rig)], [false, 0]);
  await add(rig, remote.url);
  await rig.run(id, 'after', call('mcp_search', { query: 'issue' }));
  assert.deepEqual([offered(rig), told(rig)], [true, 1]);
  assert.match(rig.lastOutput(), /"name":"create_issue"/);
  await rig.api('/v1/mcp/servers/tracker', {}, 'DELETE');
  await rig.run(id, 'off');
  assert.equal(offered(rig), false);
});

test("the web tools point to Firecrawl's own server, and to no other", async () => {
  await using other = mcpServer({ key: KEY });
  await using firecrawl = mcpServer({ key: KEY, extra: 'firecrawl_search' });
  await using rig = await lifecycleRig({ FIRECRAWL_API_KEY: 'fc-test' });
  const { id } = await rig.create();
  const pointers = () => rig.bodies.at(-1)?.match(/The Firecrawl MCP server can do more/g)?.length ?? 0;

  for (const [remote, expected] of [
    [other, 0],
    [firecrawl, 2],
  ] as const) {
    await add(rig, remote.url);
    assert.equal((await rig.api('/v1/mcp/servers/tracker/test', {})).status, 200);
    await rig.run(id, 'hello');
    assert.deepEqual([offered(rig), pointers()], [true, expected]);
  }
});

test('a key that a server repeats is in no request to the model, transcript, log, trace or table', async () => {
  const traces: string[] = [];

  using collector = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      traces.push(await request.text());

      return Response.json({});
    },
  });

  const url = `http://127.0.0.1:${collector.port}`;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = url;
  startTelemetry(readEnv({ ...settings, DATA_DIR: '/unused', OTEL_EXPORTER_OTLP_ENDPOINT: url }));

  try {
    await using remote = mcpServer({ key: KEY });
    await using rig = await lifecycleRig();
    await add(rig, remote.url);
    const { id } = await rig.create();

    const logged = await printed(async () => {
      await rig.run(id, 'echo', [use('echo', { text: 'hello' }), call('mcp_search', { query: 'echo' })]);
      remote.refuse(500);
      await rig.run(id, 'again', use('echo', { text: 'hello' }));
    });

    const history = JSON.stringify(await rig.history(id));
    assert.match(history, /hello: \[redacted\]/);
    assert.match(history, /It answered HTTP 500/);
    await stopTelemetry();
    const traced = traces.join('\n');
    assert.match(traced, /"name":"tool\.mcp\.tracker\.echo"/);
    assert.match(traced, /"name":"tool\.mcp_search"/);
    const everything = [logged, history, traced, ...rig.bodies, await storedText(rig.dataDir)];
    for (const text of everything) assert.ok(!text.includes(KEY));
  } finally {
    await stopTelemetry();
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  }
});

test('a call that a restart cut off is not run again, and the agent is told', async () => {
  await using remote = mcpServer({ key: KEY });
  await using rig = await lifecycleRig();
  await add(rig, remote.url);
  const { id } = await rig.create();
  await rig.accepted(await rig.send(id, 'wait', undefined, use('wait')));
  await waitFor(() => remote.ran.includes('wait'), Boolean);
  await rig.restart();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.bodies.at(-1) ?? '', /mcp_call was interrupted and may have partially run/);
  assert.deepEqual(remote.ran, ['wait']);
});
