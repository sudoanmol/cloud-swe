/**
 * Path: server/test/browser.test.ts
 * Used by: bun run test.
 * Purpose: The agent's browser on the egress double, through the real tools: a page served with bash_background and opened with agent-browser fetches a network-secret host across origins (preflight included) and gets the upstream's answer, because each login shell adds the sandbox CA to Chromium's NSS database. The browser survives between bash calls, a screenshot reads back as an image, and a browser with an empty trust database is refused.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CreateSessionResponse, OperationReceipt, Session } from '@cloud-swe/protocol';
import { type Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import { DockerExecResult } from '../src/workspaces/docker.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, callApi, type Json, model, waitFor } from './rig.ts';
import { forwardOutbound, runtime } from './runtime.ts';

// bun run test always starts the browser's egress double; a missing URL is a broken setup, not a reason to skip.
const SANDBOX = process.env.BROWSER_SANDBOX_URL ?? '';

if (!SANDBOX) throw new Error('BROWSER_SANDBOX_URL is required');

const SECRET = 'sk-browser-real-value';
const HOST = 'api.fakeprovider.test';
const PORT = 8815;

// A front end on another origin calls the provider with the key, which makes the browser send a preflight first.
const SERVER = String.raw`
const page = (key) => '<!doctype html><title>Browser check</title><h1>Provider status</h1><p id="out">waiting</p>' +
  '<script>fetch("https://${HOST}/echo", { headers: { authorization: "Bearer ' + key + '" } })' +
  '.then((r) => r.text()).then((t) => { out.textContent = "answer: " + t; }, (e) => { out.textContent = "failed: " + e; });</script>';
require('node:http').createServer((request, response) => {
  response.setHeader('content-type', 'text/html');
  response.end(page(process.env.KEY));
}).listen(3000, '127.0.0.1', () => console.log('serving on 3000'));
`;

const CORS = { 'Access-Control-Allow-Origin': '*' };

const Block = z.looseObject({ type: z.string() });
const Request = z.object({ messages: z.array(z.object({ content: z.union([z.string(), z.array(Block)]) })) });

/** The content blocks of the tool result for `callId` in a captured model request. */
function resultBlocks(body: string, callId: string) {
  const blocks = Request.parse(JSON.parse(body)).messages.flatMap(({ content }) =>
    Array.isArray(content) ? content : [],
  );

  const result = blocks.find((block) => block.type === 'tool_result' && block.tool_use_id === callId);

  return z.array(Block).parse(result?.content);
}

async function exec(workspaceId: string, command: string) {
  const response = await fetch(new URL(`/workspaces/${workspaceId}/exec`, SANDBOX), {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, timeoutMs: 60_000 }),
  });

  if (!response.ok) throw new Error(`sandbox exec failed: ${response.status}`);

  return DockerExecResult.parse(await response.json());
}

test('the agent checks a page in the sandbox browser, which trusts the egress CA', { timeout: 240_000 }, async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-browser-'));
  const calls: Call[][] = [];
  const bodies: string[] = [];
  // What the provider received, as `METHOD path verdict`, preflights included.
  const seen: string[] = [];

  const mf = runtime(storage, {
    bindings: {
      MODEL_ID: model.id,
      ANTHROPIC_API_KEY: 'fake-key',
      PUBLIC_URL: `http://${hostname()}:${PORT}`,
      DOCKER_SANDBOX_URL: SANDBOX,
      DOCKER_SANDBOX_ROOT: '1',
    },
    dev: {
      outboundService: {
        type: 'fetcher',
        handler: async (request: WorkerRequest) => {
          const url = new URL(request.url);

          if (url.hostname === 'api.anthropic.com') {
            const body = await request.text();
            const titled = answerTitle(body);

            if (titled) return titled;
            bodies.push(body);

            return modelAnswer(model.id, calls.shift() ?? []);
          }

          if (url.hostname !== HOST) return forwardOutbound(request);
          const auth = request.headers.get('authorization');
          const verdict = auth === `Bearer ${SECRET}` ? 'real-key' : auth ? 'wrong-key' : 'no-key';
          seen.push(`${request.method} ${url.pathname} ${verdict}`);

          if (request.method === 'OPTIONS') {
            const allow = { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'authorization' };

            return new WorkerResponse(null, { status: 204, headers: { ...CORS, ...allow } });
          }

          return new WorkerResponse(`${verdict} ${request.method} ${url.pathname}`, { status: 200, headers: CORS });
        },
      },
    },
    listen: { host: '0.0.0.0', port: PORT },
  });

  let workspace = '';

  try {
    const base = await mf.ready;
    const api = (path: string, method?: string, body?: Json) => callApi(base, path, method, body);

    await api('/v1/environments/dev', 'PUT', {});
    await api('/v1/environments/dev/network-secrets/KEY', 'PUT', { value: SECRET, hosts: [HOST] });

    const created = await api('/v1/sessions', 'POST', {
      operationId: crypto.randomUUID(),
      template: 'base',
      environment: 'dev',
      model,
    });

    assert.equal(created.status, 201, await created.clone().text());
    const session = CreateSessionResponse.parse(await created.json()).session;
    workspace = session.workspace.id;

    /** One model step that makes `call`, then ends the turn; returns the request that carried its result. */
    const step = async (call: Call) => {
      calls.push([call], []);

      const sent = await api(`/v1/sessions/${session.id}/conversations/1/messages`, 'POST', {
        operationId: crypto.randomUUID(),
        text: call.id,
      });

      assert.equal(sent.status, 202, await sent.clone().text());
      const { runId } = OperationReceipt.parse(await sent.json());

      await waitFor(
        async () => Session.parse(await (await api(`/v1/sessions/${session.id}`)).json()),
        ({ run }) => run.kind === 'completed' && run.runId === runId,
        90_000,
      );

      return bodies.at(-1) ?? '';
    };

    const bash = async (id: string, command: string) => {
      const result = toolResults(await step({ id, name: 'bash', arguments: { command } })).find(
        ({ callId }) => callId === id,
      );

      assert.ok(result, `no result for ${id}`);

      return result.output;
    };

    await t.test('a page started with bash_background and opened in one call is still open in the next', async () => {
      await step({ id: 'write', name: 'write', arguments: { path: 'server.js', content: SERVER } });
      await step({ id: 'serve', name: 'bash_background', arguments: { command: 'node server.js' } });

      const opened = await bash(
        'open',
        'until curl -sf -o /dev/null http://127.0.0.1:3000/; do sleep 0.1; done; agent-browser open http://127.0.0.1:3000/',
      );

      assert.match(opened, /Browser check/, opened);

      const snapshot = await bash('snapshot', 'agent-browser wait --text "answer:" && agent-browser snapshot');
      assert.match(snapshot, /heading "Provider status"/, snapshot);
      assert.match(snapshot, /answer: real-key GET \/echo/, snapshot);
      assert.equal(snapshot.includes(SECRET), false);
    });

    await t.test("the page's cross-origin call reached the provider after its preflight", () => {
      assert.deepEqual(seen, ['OPTIONS /echo no-key', 'GET /echo real-key']);
    });

    await t.test('a screenshot taken in a later call opens with read as an image', async () => {
      assert.match(await bash('shoot', 'agent-browser screenshot shot.png'), /Screenshot saved/);

      const blocks = resultBlocks(await step({ id: 'look', name: 'read', arguments: { path: 'shot.png' } }), 'look');
      assert.equal(blocks.filter((block) => block.type === 'image').length, 1, JSON.stringify(blocks));
    });

    await t.test('close ends the browser', async () => {
      // This session's Chromium processes, by their $HOME: the live model test may run a browser in this double too.
      // No `ps` in the double, and the brackets keep grep from matching its own command line.
      const chromium = () =>
        exec(
          workspace,
          `for p in /proc/[0-9]*; do grep -qa '[c]hrome' $p/cmdline 2>/dev/null && tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx "HOME=$HOME" && echo $p; done | wc -l`,
        );

      assert.notEqual((await chromium()).stdout.trim(), '0', 'the check finds the running browser');
      assert.match(await bash('close', 'agent-browser close'), /Browser closed/);
      await waitFor(chromium, ({ stdout }) => stdout.trim() === '0');
    });

    await t.test(
      'a browser with an empty trust database is refused, so the shared one is what trusts the CA',
      async () => {
        const refused = await exec(
          workspace,
          [
            'export HOME=$(mktemp -d)',
            'agent-browser --session untrusted open https://api.fakeprovider.test/echo 2>&1',
            'agent-browser --session untrusted close >/dev/null 2>&1',
          ].join('; '),
        );

        assert.match(refused.stdout, /ERR_CERT_AUTHORITY_INVALID/, refused.stdout);
      },
    );
  } finally {
    await mf.dispose();
    await rm(storage, { recursive: true, force: true });

    // The browser runs in its own session, so deleting the sandbox would leave it running in the double.
    if (workspace) await exec(workspace, 'agent-browser close --all').catch(() => undefined);

    if (workspace)
      await fetch(new URL(`/workspaces/${workspace}`, SANDBOX), {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}` },
      }).catch(() => undefined);
  }
});
