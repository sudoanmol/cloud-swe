/**
 * Path: server/test/revyl.test.ts
 * Used by: bun run test.
 * Purpose: The real Revyl CLI, run as an agent command on its own egress double, reaches a stand-in for backend.revyl.ai with the network secret's real key while the sandbox holds only the placeholder; the device read finds the device session the sandbox asked Revyl about and reports it live, off or unreachable; and the Revyl prompt section appears only when the session's environment holds REVYL_API_KEY.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ApiError, CreateSessionResponse, OperationReceipt, Session } from '@cloud-swe/protocol';
import { Device } from '@cloud-swe/protocol/device';
import { type Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';

import { DockerExecResult } from '../src/workspaces/docker.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { answerTitle, modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, callApi, type Json, model, waitFor } from './rig.ts';
import { forwardOutbound, runtime } from './runtime.ts';

// bun run test always starts this egress double; a missing URL is a broken setup, not a reason to skip.
const SANDBOX = process.env.REVYL_SANDBOX_URL ?? '';

if (!SANDBOX) throw new Error('REVYL_SANDBOX_URL is required');

const SECRET = 'revyl-swap-test-real-value';
const WRONG = 'revyl-swap-test-wrong-value';
const HOST = 'backend.revyl.ai';
const PORT = 8813;
const SECTION = '# Checking iOS work on Revyl';

// The 200 answer of GET /api/v1/entity/users/get_user_uuid: every field of `AuthInfo` in the CLI's openapi.json
// (v0.3.80), with invented values. The CLI reads user_id, org_id, org_name, email and concurrency_limit.
const AUTH_INFO = {
  user_id: '6f1d2b1e-4a57-4d7e-9a43-0c9e3f1b2a10',
  org_id: '0b7a9c55-3d1e-4f6a-8b2c-7e4d5f6a7b8c',
  org_name: 'Stand-in org',
  email: 'agent@example.test',
  concurrency_limit: 2,
  ios_concurrency_limit: null,
  android_concurrency_limit: null,
  permissions: null,
  user_role: 'owner',
  service: false,
  is_runtime_principal: false,
  proxy_enabled: null,
  api_key: null,
};

type Seen = { method: string; path: string; authorization: string | null; userAgent: string | null };

const DEVICE = '0d5f4c0e-8a53-4f1e-9d2b-6c1a7e3f9b21';
const OTHER_DEVICE = '7b1e2a90-3c4d-4e5f-8a6b-9c0d1e2f3a4b';
const DEVICE_PATH = `/api/v1/execution/device-sessions/${DEVICE}`;
const WHEP = 'https://revyl-realtime-bridge.revyl.workers.dev/play/35a0bab7c2fa422d';

// The fields the server reads from GET /api/v1/execution/device-sessions/:id, with the values a real session gave on
// 2026-12-20 (CLI v0.3.80). An ended session still carries its `whep_url`, so the status alone says it is over.
const DEVICE_DETAIL = {
  id: DEVICE,
  status: 'running',
  viewer_kind: 'whep',
  platform: 'ios',
  device_model: 'iPhone 18 Pro Max',
  os_version: 'iOS 27.0',
  screen_width: 440,
  screen_height: 956,
  whep_url: WHEP,
};

/** What the stand-in answers for the device session, set by each device check. */
type DeviceAnswer = { status: number; body: Json; waitMs: number };

const device: DeviceAnswer = { status: 200, body: DEVICE_DETAIL, waitMs: 0 };

/** Stands in for Revyl's backend: the key check behind `revyl auth status`, and FastAPI's 404 for anything else. */
async function backend(request: WorkerRequest, seen: Seen[]) {
  const url = new URL(request.url);
  const authorization = request.headers.get('authorization');
  seen.push({
    method: request.method,
    path: url.pathname,
    authorization,
    userAgent: request.headers.get('user-agent'),
  });

  const json = (status: number, body: Json) =>
    new WorkerResponse(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  if (request.method === 'GET' && url.pathname === DEVICE_PATH) {
    if (authorization !== `Bearer ${SECRET}`) return json(401, { detail: 'Invalid API key' });
    await new Promise((resolve) => setTimeout(resolve, device.waitMs));

    return json(device.status, device.body);
  }

  if (request.method !== 'GET' || url.pathname !== '/api/v1/entity/users/get_user_uuid')
    return json(404, { detail: 'Not Found' });

  if (authorization !== `Bearer ${SECRET}`) return json(401, { detail: 'Invalid API key' });

  return json(200, AUTH_INFO);
}

/** Runs a script on the egress double, as the sandbox user unless `root`, in a login shell as the agent's are. */
async function run(workspaceId: string, script: string, user?: 'root') {
  const response = await fetch(new URL(`/workspaces/${workspaceId}/exec`, SANDBOX), {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}`, 'Content-Type': 'application/json' },
    // JSON leaves `user` out when it is undefined, which the double reads as the sandbox user.
    body: JSON.stringify({ command: script, timeoutMs: 30_000, user }),
  });

  if (!response.ok) throw new Error(`sandbox exec failed: ${response.status}`);

  return DockerExecResult.parse(await response.json());
}

/** The JSON object a `--json` command printed among the command's other lines. */
function printedJson(output: string) {
  const json = /^\{[\s\S]*^\}/m.exec(output)?.[0];
  assert.ok(json, output);

  return JSON.parse(json);
}

test(
  'the real revyl CLI reaches Revyl with the real key while the sandbox holds a placeholder',
  { timeout: 180_000 },
  async (t) => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-revyl-'));
    const calls: Call[][] = [];
    const bodies: string[] = [];
    const seen: Seen[] = [];

    const mf = runtime(storage, {
      bindings: {
        MODEL_ID: model.id,
        ANTHROPIC_API_KEY: 'fake-key',
        PUBLIC_URL: `http://${hostname()}:${PORT}`,
        DOCKER_SANDBOX_URL: SANDBOX,
        DOCKER_SANDBOX_ROOT: '1',
        DEVICE_READ_MS: '1500',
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

            if (url.hostname === HOST) return backend(request, seen);

            return forwardOutbound(request);
          },
        },
      },
      listen: { host: '0.0.0.0', port: PORT },
    });

    let workspace: string | undefined;

    try {
      const base = await mf.ready;
      const api = (path: string, method?: string, body?: Json) => callApi(base, path, method, body);

      await api('/v1/environments/dev', 'PUT', {});
      await api('/v1/environments/dev/network-secrets/REVYL_API_KEY', 'PUT', { value: SECRET, hosts: [HOST] });

      const created = await api('/v1/sessions', 'POST', {
        operationId: crypto.randomUUID(),
        template: 'base',
        environment: 'dev',
        model,
      });

      assert.equal(created.status, 201, await created.clone().text());
      const session = CreateSessionResponse.parse(await created.json()).session;
      workspace = session.workspace.id;
      const box = workspace;

      /** Runs one command through the agent's `bash` tool and returns its output. */
      const agent = async (command: string) => {
        calls.push([{ id: crypto.randomUUID(), name: 'bash', arguments: { command } }], []);

        const sent = await api(`/v1/sessions/${session.id}/conversations/1/messages`, 'POST', {
          operationId: crypto.randomUUID(),
          text: 'check',
        });

        assert.equal(sent.status, 202, await sent.clone().text());
        const { runId } = OperationReceipt.parse(await sent.json());

        await waitFor(
          async () => Session.parse(await (await api(`/v1/sessions/${session.id}`)).json()),
          ({ run: current }) => current.kind === 'completed' && current.runId === runId,
          60_000,
        );

        return toolResults(bodies.at(-1) ?? '').at(-1)?.output ?? '';
      };

      await t.test('revyl auth status sends the real key and reports it valid', async () => {
        const output = await agent('echo "KEY=$REVYL_API_KEY"; revyl auth status --json; echo "exit=$?"');

        assert.match(output, /KEY=cloudswe_ph_REVYL_API_KEY_[0-9a-f]{32}\n/);
        assert.match(output, /exit=0/);
        assert.equal(output.includes(SECRET), false);

        assert.deepEqual(printedJson(output), {
          authenticated: true,
          credential_status: 'valid',
          auth_method: 'env',
          email: AUTH_INFO.email,
          user_id: AUTH_INFO.user_id,
          org_id: AUTH_INFO.org_id,
          org_name: AUTH_INFO.org_name,
          expired: false,
          expires_in_seconds: null,
        });

        // The CLI's one request, quieted as the template quiets it: no telemetry post.
        assert.deepEqual(
          seen.map(({ method, path, authorization }) => ({ method, path, authorization })),
          [{ method: 'GET', path: '/api/v1/entity/users/get_user_uuid', authorization: `Bearer ${SECRET}` }],
        );
        assert.match(seen[0]?.userAgent ?? '', /^revyl-cli\/v0\.3\.80$/);
      });

      await t.test("the CLI reports Revyl's refusal of a wrong key", async () => {
        await api('/v1/environments/dev/network-secrets/REVYL_API_KEY', 'PUT', { value: WRONG, hosts: [HOST] });
        const output = await agent('revyl auth status --json');

        assert.equal(printedJson(output).credential_status, 'rejected');
        assert.equal(seen.at(-1)?.authorization, `Bearer ${WRONG}`);
        assert.equal(output.includes(WRONG), false);
      });

      await t.test('the Revyl section is in the prompt when the key is a network secret', () => {
        assert.ok(bodies[0]?.includes(SECTION));
      });

      const deviceRead = () => api(`/v1/sessions/${session.id}/device`);
      const asked = () => seen.filter(({ path }) => path === DEVICE_PATH).length;

      /** The sandbox asks Revyl about a device session, as the CLI does when it starts one and before each action. */
      const sandboxAsks = (id: string) =>
        agent(
          `curl -s -o /dev/null -w 'status=%{http_code}' -H "Authorization: Bearer $REVYL_API_KEY" https://${HOST}/api/v1/execution/device-sessions/${id}`,
        );

      await t.test('with no device seen, the device read is off and asks Revyl nothing', async () => {
        const before = seen.length;
        const read = await deviceRead();

        assert.equal(read.status, 200);
        assert.deepEqual(await read.json(), { state: 'off' });
        assert.equal(seen.length, before);
      });

      await t.test('a device the sandbox asked Revyl about is live, read with the real key', async () => {
        await api('/v1/environments/dev/network-secrets/REVYL_API_KEY', 'PUT', { value: SECRET, hosts: [HOST] });
        assert.match(await sandboxAsks(DEVICE), /status=200/);

        const read = await deviceRead();
        const text = await read.text();

        assert.equal(read.status, 200, text);
        assert.deepEqual(JSON.parse(text), {
          state: 'live',
          stream: { protocol: 'whep', url: WHEP },
          model: 'iPhone 18 Pro Max',
        });
        assert.equal(text.includes(SECRET), false);
        // The Worker's own request, not the sandbox's: the last one Revyl saw carries the key and no CLI user agent.
        assert.equal(seen.at(-1)?.path, DEVICE_PATH);
        assert.equal(seen.at(-1)?.authorization, `Bearer ${SECRET}`);
        assert.doesNotMatch(seen.at(-1)?.userAgent ?? '', /revyl-cli/);
      });

      await t.test('a session Revyl refused to describe is not noted over the live one', async () => {
        assert.match(await sandboxAsks(OTHER_DEVICE), /status=404/);
        const before = asked();

        assert.equal(Device.parse(await (await deviceRead()).json()).state, 'live');
        assert.equal(asked(), before + 1);
      });

      await t.test('a device still starting is off and stays noted', async () => {
        device.body = { ...DEVICE_DETAIL, status: 'starting', whep_url: null };
        assert.deepEqual(await (await deviceRead()).json(), { state: 'off' });

        device.body = DEVICE_DETAIL;
        assert.equal(Device.parse(await (await deviceRead()).json()).state, 'live');
      });

      await t.test("a Revyl that fails or hangs is device_unreachable, with none of Revyl's words", async () => {
        device.status = 500;
        device.body = { detail: 'upstream-only words' };
        const failed = await deviceRead();
        const text = await failed.text();

        assert.equal(failed.status, 503, text);
        assert.equal(ApiError.parse(JSON.parse(text)).error.code, 'device_unreachable');
        assert.equal(text.includes('upstream-only'), false);

        device.status = 200;
        device.body = DEVICE_DETAIL;
        device.waitMs = 4000;
        const started = Date.now();
        const hung = await deviceRead();

        assert.equal(hung.status, 503);
        assert.equal(ApiError.parse(await hung.json()).error.code, 'device_unreachable');
        // The read's own limit (1.5 s here), not the stand-in's 4 s.
        assert.ok(Date.now() - started < 3500, `took ${Date.now() - started} ms`);

        // Neither failure dropped the note.
        device.waitMs = 0;
        assert.equal(Device.parse(await (await deviceRead()).json()).state, 'live');
      });

      await t.test('an ended device is off and forgotten, so Revyl is not asked again', async () => {
        // As Revyl answers after a stop: the status says it is over, and the stream address is still there.
        device.body = { ...DEVICE_DETAIL, status: 'completed' };
        assert.deepEqual(await (await deviceRead()).json(), { state: 'off' });

        device.body = DEVICE_DETAIL;
        const before = asked();

        assert.deepEqual(await (await deviceRead()).json(), { state: 'off' });
        assert.equal(asked(), before);
      });

      await t.test('with the key removed, the device read is off and sends Revyl nothing', async () => {
        assert.match(await sandboxAsks(DEVICE), /status=200/);
        assert.equal(Device.parse(await (await deviceRead()).json()).state, 'live');

        await api('/v1/environments/dev/network-secrets/REVYL_API_KEY', 'DELETE');
        const before = seen.length;

        assert.deepEqual(await (await deviceRead()).json(), { state: 'off' });
        assert.equal(seen.length, before);
        await api('/v1/environments/dev/network-secrets/REVYL_API_KEY', 'PUT', { value: WRONG, hosts: [HOST] });
      });

      await t.test('the device read of an unknown session is a 404', async () => {
        const read = await api(`/v1/sessions/${crypto.randomUUID()}/device`);

        assert.equal(read.status, 404);
        assert.equal(ApiError.parse(await read.json()).error.code, 'session_not_found');
      });

      await t.test('no file in the sandbox holds the real key, though the placeholder is there to find', async () => {
        const read = `node -p 'require(process.env.HOME + "/.cloud-swe/env.json").REVYL_API_KEY'`;
        const placeholder = (await run(box, read)).stdout.trim();

        assert.match(placeholder, /^cloudswe_ph_REVYL_API_KEY_[0-9a-f]{32}$/);

        const places = '/workspace /tmp /etc /var/log /run /root /home';

        const find = (needle: string) =>
          run(box, `grep -rl --exclude-dir=proc -e '${needle}' ${places} 2>/dev/null; true`, 'root');

        assert.match((await find(placeholder)).stdout, /\.cloud-swe\/env\.json/);
        assert.equal((await find(SECRET)).stdout, '');
        assert.equal((await find(WRONG)).stdout, '');
      });
    } finally {
      await mf.dispose();
      await rm(storage, { recursive: true, force: true });

      if (workspace)
        await fetch(new URL(`/workspaces/${workspace}`, SANDBOX), {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}` },
        }).catch(() => undefined);
    }
  },
);

test(
  'the Revyl section is in the prompt only when the environment holds REVYL_API_KEY',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      await rig.api('/v1/environments/plain', {}, 'PUT');
      await rig.api('/v1/environments/plain/variables/FOO', { value: 'one' }, 'PUT');
      await rig.api('/v1/environments/ios', {}, 'PUT');
      await rig.api('/v1/environments/ios/variables/REVYL_API_KEY', { value: 'a-dev-key' }, 'PUT');

      /** The system prompt of a session's first model request. */
      const prompt = async (environment: string) => {
        const session = await rig.create(environment);
        const before = rig.bodies.length;
        await rig.accepted(await rig.send(session.id, 'hello'));
        await rig.settled(session.id);

        return rig.bodies[before] ?? '';
      };

      const plain = await prompt('plain');
      assert.match(plain, /Normal variables: `FOO`/);
      assert.equal(plain.includes(SECTION), false);

      const ios = await prompt('ios');
      assert.ok(ios.includes(SECTION));
      assert.ok(ios.includes('revyl device stop -s <session_id>'));
    } finally {
      await rig.close();
    }
  },
);
