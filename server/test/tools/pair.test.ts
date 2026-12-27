import assert from 'node:assert/strict';
import test from 'node:test';

import { modelMessages } from '../../src/harness/context.ts';
import { toolCalls } from '../../src/harness/entries.ts';
import { innerCall } from '../../src/harness/tool-call.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { mcpServer } from '../support/mcp-server.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, model, waitFor } from '../support/rig.ts';
import { says } from '../support/runner-rig.ts';

const through = (args: Call['arguments']): Call => ({ ...call('tool_call'), arguments: args });

/** A chat whose model makes one call at a time, and what comes back for it. */
async function chat() {
  const rig = await lifecycleRig();
  const { id } = await rig.create();

  return {
    rig,
    id,
    use: async (asked: Call) => {
      const steps = [[asked]];
      rig.setAnswer(() => modelAnswer(model.id, steps.shift() ?? []));
      await rig.run(id, 'go');

      return toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '';
    },
    [Symbol.asyncDispose]: () => rig[Symbol.asyncDispose](),
  };
}

test('a rare tool is found by what it does, called through tool_call, and shown as itself', async () => {
  await using it = await chat();
  const found = await it.use(call('tool_search', { query: 'read the output of a background command' }));
  assert.match(found.split('\n')[1] ?? '', /^\{"name":"bash_output","description":.*"inputSchema":\{.*"offset"/);

  assert.equal(await it.use(through({ tool: 'bash_output' })), 'No background commands.');
  const { entries } = await it.rig.history(it.id);
  const card = entries.findLast((entry) => entry.kind === 'tool');
  assert.deepEqual([card?.name, card?.arguments], ['bash_output', {}]);
});

test('a result names the next call, which runs as it stands', async () => {
  await using it = await chat();
  const started = await it.use(call('bash', { command: 'echo up; exec sleep 60', background: true }));
  const calls = [...started.matchAll(/`tool_call` with (\{.*?\}\})/g)].map(([, args = '']) => JSON.parse(args));
  assert.deepEqual(
    calls.map(({ tool }) => tool),
    ['bash_output', 'bash_stop'],
  );
  assert.match(
    await waitFor(
      () => it.use(through(calls[0])),
      (said) => said.includes('up'),
    ),
    /: running\.[^]*\nup\n/,
  );
  assert.match(await it.use(through(calls[1])), /stopped by the agent/);
});

test('what a model gets nearly right still works, and what is wrong is answered with the schema', async () => {
  await using it = await chat();
  assert.equal(await it.use(through({ tool: 'bash_output', server: '', arguments: '{}' })), 'No background commands.');
  assert.match(await it.use(through({ tool: 'bash', arguments: { command: 'echo listed' } })), /^listed/);
  assert.match(await it.use(through({ tool: 'tool_call', arguments: { tool: 'task_status' } })), /no subagents/);

  assert.equal(await it.use(through({ tool: 'bash_output', server: null, read: null })), 'No background commands.');
  // Without its value, the call would remove the variable.
  const beside = through({ tool: 'set_environment_variable', arguments: { name: 'PORT' }, value: '3000' });
  assert.deepEqual(innerCall({ type: 'toolCall', ...beside }).arguments, { name: 'PORT', value: '3000' });
  const cut = await it.use(through({ tool: 'bash_output', arguments: '{"id": "abc", ' }));
  assert.match(cut, /arguments: expected object, got string/);

  const wrong = await it.use(through({ tool: 'bash_stop', arguments: { command: 'x' } }));
  assert.match(wrong, /What bash_stop takes, as a JSON schema: \{"type":"object","properties":\{"id":/);
  assert.match(wrong, /\[error\] .*bash_stop[^]*id/);

  assert.match(
    await it.use(through({ tool: 'bash_restart' })),
    /Tool bash_restart is not available. `tool_search` finds/,
  );
  assert.match(await it.use(through({})), /Give `tool`, and `server` for one of an MCP server/);
  assert.match(await it.use(through({ server: 'own', tool: 'bash_output' })), /Your own tools have no `server`/);
});

test("a tool of the agent's own is found by its name without a server being asked, and beside theirs by its words", async () => {
  await using remote = mcpServer();
  await using it = await chat();
  await it.rig.api('/v1/mcp/servers/tracker', { url: remote.url }, 'PUT');
  assert.match(await it.use(call('tool_search', { query: 'thread_send' })), /"name":"thread_send"/);
  assert.equal(remote.requests.length, 0);

  const both = await it.use(call('tool_search', { query: 'echo a message to a session' }));
  assert.match(both, /"server":"tracker","name":"echo"/);
  assert.match(both, /"name":"thread_send"/);
  assert.doesNotMatch(await it.use(call('tool_search', { query: 'message', server: 'tracker' })), /thread_send/);
});

test("no listed tool's schema refers to itself, which Google refuses", async () => {
  await using it = await chat();
  await it.use(call('bash', { command: 'true' }));
  assert.doesNotMatch(it.rig.bodies[0] ?? '', /"\$ref"/);
});

test('each result goes back under the name that the model called', () => {
  const message = says('', { ...through({ tool: 'thread_list' }), id: 'a' });
  assert.equal(toolCalls(message)[0]?.name, 'thread_list');
  const createdAt = new Date(0).toISOString();

  const sent = modelMessages([
    { id: 1, createdAt, kind: 'assistant', message },
    {
      id: 2,
      createdAt,
      kind: 'tool_result',
      call: { entryId: 1, callId: 'a' },
      result: { toolName: 'thread_list', content: [], isError: false, diagnostics: [] },
    },
  ]);

  assert.deepEqual(
    sent.map((one) => (one.role === 'toolResult' ? one.toolName : one.role)),
    ['assistant', 'tool_call'],
  );
});
