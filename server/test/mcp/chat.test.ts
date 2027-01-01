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

const use = (tool: string, args = {}) => call('tool_call', { server: 'tracker', tool, arguments: args });
// With its description, so that an earlier call in the chat doesn't count.
const told = (rig: Rig) => rig.bodies.at(-1)?.match(/MCP servers are connected/g)?.length ?? 0;

test('a chat is told of the servers with the first one, also a chat that was open before', async () => {
  await using remote = mcpServer({ key: KEY });
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  await rig.run(id, 'before');
  assert.equal(told(rig), 0);
  await add(rig, remote.url);
  await rig.run(id, 'after', call('tool_search', { query: 'issue' }));
  assert.equal(told(rig), 1);
  assert.match(rig.lastOutput(), /"name":"create_issue"/);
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

  try {
    await using remote = mcpServer({ key: KEY });
    await using rig = await lifecycleRig();
    startTelemetry(readEnv({ ...settings, DATA_DIR: '/unused', OTEL_EXPORTER_OTLP_ENDPOINT: url }), rig.services().db);
    await add(rig, remote.url);
    const { id } = await rig.create();

    const logged = await printed(async () => {
      await rig.run(id, 'echo', [use('echo', { text: 'hello' }), call('tool_search', { query: 'echo' })]);
      remote.refuse(500);
      await rig.run(id, 'again', use('echo', { text: 'hello' }));
    });

    const history = JSON.stringify(await rig.history(id));
    assert.match(history, /hello: \[redacted\]/);
    assert.match(history, /It answered HTTP 500/);
    await stopTelemetry();
    const traced = traces.join('\n');
    assert.match(traced, /"name":"tool\.mcp\.tracker\.echo"/);
    assert.match(traced, /"name":"tool\.tool_search"/);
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
  assert.match(rig.bodies.at(-1) ?? '', /tool_call was interrupted and may have partially run/);
  assert.deepEqual(remote.ran, ['wait']);
});
