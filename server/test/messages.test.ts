/**
 * Path: server/test/messages.test.ts
 * Used by: pnpm test.
 * Purpose: Durable message admission, retries, run state and sanitized provider failure over HTTP, the tools a session offers the model, the session title and its usage.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ApiError, CreateSessionResponse, OperationReceipt, Session } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';
import { calculateCost } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import { DockerWorkspaceInfo } from '../src/workspaces/docker.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { answerTitle, generatedTitle, modelAnswer, providerError } from './model-answer.ts';
import { callApi, headers, model, runEnded, sandboxLedger, storedText, waitFor } from './rig.ts';
import { runtime, type RuntimeOptions } from './runtime.ts';
import { TOOL_NAMES } from './tool-names.ts';

const secret = 'test-model-key-never-persist';

const ToolList = z.object({ tools: z.array(z.object({ name: z.string() })) });

test(
  'durable HTTP message admission, retries, run state and sanitized provider failure',
  { timeout: 30_000 },
  async () => {
    const storage = await mkdtemp(join(tmpdir(), 'cloud-swe-messages-'));
    const bindings = { WORKSPACE_BACKEND: 'docker', MODEL_ID: model.id, ANTHROPIC_API_KEY: secret };
    let calls = 0;
    let release: (() => void) | undefined;
    let failProvider = false;
    let firstRequest: string | undefined;
    // Recorded here and asserted after the run: an assert inside the handler fails Miniflare's fetch, not the test.
    const strayHosts: string[] = [];
    const wrongKeys: Array<string | null> = [];
    const wrongPaths: string[] = [];
    const sandboxes = sandboxLedger();

    const dev = {
      outboundService: {
        type: 'fetcher',
        handler: async (request) => {
          if (new URL(request.url).hostname !== 'api.anthropic.com') {
            if (new URL(request.url).hostname !== 'sandbox') strayHosts.push(new URL(request.url).hostname);
            sandboxes.note(request.method, request.url, request.headers.get('authorization'));
            const response = await fetch(request.url, { method: request.method, headers: [...request.headers] });

            return new WorkerResponse(await response.arrayBuffer(), {
              status: response.status,
              headers: { 'Content-Type': response.headers.get('Content-Type') ?? 'application/json' },
            });
          }

          // The title request too goes out with the session's own key.
          if (request.headers.get('x-api-key') !== secret) wrongKeys.push(request.headers.get('x-api-key'));

          if (new URL(request.url).pathname !== '/v1/messages') wrongPaths.push(new URL(request.url).pathname);
          const body = await request.text();
          const titled = answerTitle(body);

          if (titled) return titled;
          calls++;
          firstRequest ??= body;

          if (failProvider) return providerError(401, 'authentication_error', secret);

          await new Promise<void>((resolve) => {
            release = resolve;
          });

          return modelAnswer(model.id);
        },
      },
    } satisfies NonNullable<RuntimeOptions['dev']>;

    let mf = runtime(storage, { bindings, dev });
    let base = await mf.ready;

    const request = (path: string, init: RequestInit = {}) =>
      fetch(new URL(path, base), {
        ...init,
        headers: { ...headers, ...init.headers },
      });

    try {
      const created = await request('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          template: 'base',
          model,
        }),
      });

      assert.equal(created.status, 201, await created.clone().text());
      const { session } = CreateSessionResponse.parse(await created.json());
      const path = `/v1/sessions/${session.id}`;
      const getSession = async () => Session.parse(await (await request(path)).json());

      const submit = (body: Record<string, string>) =>
        request(path + '/conversations/1/messages', { method: 'POST', body: JSON.stringify(body) });

      const input = { operationId: crypto.randomUUID(), text: 'Say hello' };

      const settled = () => waitFor(getSession, runEnded);

      assert.equal(session.title, null);
      assert.equal((await submit({ ...input, text: '  ' })).status, 400);
      assert.equal((await submit({ ...input, token: secret })).status, 400);
      assert.equal(
        (await request(`/v1/sessions/${crypto.randomUUID()}/conversations/1/messages`, { method: 'POST', body: '{}' }))
          .status,
        404,
      );
      assert.equal(
        (await fetch(new URL(path + '/conversations/1/messages', base), { method: 'POST', body: '{}' })).status,
        401,
      );

      const responses = await Promise.all([submit(input), submit(input), submit(input)]);
      const receipts = [];

      for (const response of responses) {
        assert.equal(response.status, 202, await response.clone().text());
        receipts.push(OperationReceipt.parse(await response.json()));
      }

      const receipt = receipts[0];
      assert.ok(receipt);
      assert.deepEqual(receipts, [receipt, receipt, receipt]);
      const active = await getSession();
      assert.deepEqual(active.run, { kind: 'running', runId: receipt.runId });
      assert.deepEqual(
        OperationReceipt.parse(await (await request(path + `/operations/${input.operationId}`)).json()),
        receipt,
      );
      const changed = await submit({ ...input, text: 'different intent' });
      assert.equal(changed.status, 409);
      assert.equal(ApiError.parse(await changed.json()).error.code, 'operation_conflict');
      const busy = await submit({ ...input, operationId: crypto.randomUUID() });
      assert.equal(busy.status, 409);
      assert.equal(ApiError.parse(await busy.json()).error.code, 'session_busy');
      assert.equal((await request(path + `/operations/${crypto.randomUUID()}`)).status, 404);
      assert.equal((await request(path + '/operations/not-an-id')).status, 400);

      (await waitFor(async () => release))();
      const completed = await settled();
      assert.deepEqual(completed.run, { kind: 'completed', runId: receipt.runId });
      assert.equal(session.updatedAt, session.createdAt);
      assert.ok(Date.parse(completed.updatedAt) > Date.parse(session.createdAt), 'activity moves updatedAt');
      assert.equal(calls, 1, 'same-ID retries admit one native input');

      // The one scripted answer reports 3 input and 5 output tokens; the session prices them at the catalog rate.
      const usage = { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 8 };

      const priced = anthropicProvider()
        .getModels()
        .find((entry) => entry.id === model.id);

      assert.ok(priced);

      const cost = calculateCost(priced, {
        ...usage,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });

      assert.equal(session.usage.totalTokens, 0);
      assert.ok(cost.total > 0);
      assert.deepEqual(completed.usage, { ...usage, cost });

      assert.deepEqual(
        ToolList.parse(JSON.parse(firstRequest ?? '{}'))
          .tools.map((tool) => tool.name)
          // Pi's own stand-in, not a tool the session offers.
          .filter((name) => name !== '__pi_deferred_placeholder__'),
        TOOL_NAMES,
      );

      // The first message names the session, and the title model's answer replaces that; a rename replaces either,
      // and later messages leave it alone.
      assert.ok([input.text, generatedTitle(input.text)].includes(completed.title ?? ''));
      await waitFor(getSession, ({ title }) => title === generatedTitle(input.text));
      const rename = (title: string) => request(path, { method: 'PATCH', body: JSON.stringify({ title }) });
      const renamed = await rename('  Greeting  ');
      assert.equal(renamed.status, 200);
      assert.equal(Session.parse(await renamed.json()).title, 'Greeting');
      assert.equal((await rename('')).status, 400);
      assert.equal(
        (await request(`/v1/sessions/${crypto.randomUUID()}`, { method: 'PATCH', body: '{"title":"x"}' })).status,
        404,
      );

      await mf.dispose();
      mf = runtime(storage, { bindings: { ...bindings, ANTHROPIC_API_KEY: '' }, dev });
      base = await mf.ready;
      assert.deepEqual((await getSession()).run, { kind: 'completed', runId: receipt.runId });
      const replay = await submit(input);
      assert.equal(replay.status, 202, 'existing receipts survive credential removal and restart');
      assert.deepEqual(OperationReceipt.parse(await replay.json()), receipt);
      const noKey = { ...input, operationId: crypto.randomUUID() };

      const box = new URL(`/workspaces/${(await getSession()).workspace.id}`, process.env.DOCKER_SANDBOX_URL);

      const boxHeaders = {
        Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN,
        'Content-Type': 'application/json',
      };

      await fetch(box + '/stop', { method: 'POST', headers: boxHeaders, body: '{}' });

      const refused = await submit(noKey);
      assert.equal(refused.status, 503);
      assert.equal(ApiError.parse(await refused.json()).error.code, 'model_unavailable');
      const boxState = DockerWorkspaceInfo.parse(await (await fetch(box, { headers: boxHeaders })).json());
      assert.equal(boxState.state, 'stopped', 'a message refused for its model never wakes the sandbox');
      assert.equal(
        (await request(path + `/operations/${noKey.operationId}`)).status,
        404,
        'missing auth reserves no admission',
      );
      assert.equal(calls, 1);

      await mf.dispose();
      mf = runtime(storage, { bindings, dev });
      base = await mf.ready;
      failProvider = true;
      assert.equal((await submit(noKey)).status, 202);
      const failed = await settled();
      assert.equal(failed.run.kind, 'failed');
      assert.equal(failed.title, 'Greeting');

      const stored = await storedText(storage);
      assert.ok(stored.includes(input.text), 'the scan finds the stored message');
      assert.equal(stored.includes(secret), false, 'no Thread stores the provider secret');
      assert.equal(JSON.stringify(failed).includes(secret), false);
      assert.equal(calls, 2);
      assert.deepEqual(strayHosts, [], 'the Worker calls only the model and the sandbox double');
      assert.deepEqual(wrongKeys, [], "every model request carries the session's key");
      assert.deepEqual(wrongPaths, [], 'every model request goes to /v1/messages');
    } finally {
      release?.();
      await mf.dispose();
      await sandboxes.deleteAll();
      await rm(storage, { recursive: true, force: true });
    }
  },
);

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

/** Saves a message's intent without handing it to Pi, as a crash between the two would leave it. */
async function seedLost(rig: Rig, session: Session, request: { mode: 'reject' | 'followUp'; attachments?: string[] }) {
  const operationId = crypto.randomUUID();
  const runId = crypto.randomUUID();

  const prepared = MessageOperation.parse({
    request: { operationId, text: 'First message before crash', ...request },
    receipt: {
      operationId,
      sessionId: session.id,
      conversationId: '1',
      runId,
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    },
    state: 'prepared',
  });

  const seeded = await fetch(new URL(`/test/sessions/${session.id}/seed-prepared-message`, rig.base()), {
    method: 'POST',
    body: JSON.stringify(prepared),
  });

  assert.equal(seeded.status, 204);
  assert.equal((await rig.session(session.id)).run.kind, 'uncertain');

  return { operationId, runId };
}

const message = (rig: Rig, sessionId: string, body: { operationId: string; mode: string; text: string }) =>
  rig.api(`/v1/sessions/${sessionId}/conversations/1/messages`, body);

test(
  'a prepared message left unresolved by a crash is finished automatically when the next message arrives',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const lost = await seedLost(rig, session, { mode: 'followUp' });

      // A brand-new message (different operationId, client never retried the lost one) finishes the saved intent.
      const next = await message(rig, session.id, {
        operationId: crypto.randomUUID(),
        mode: 'followUp',
        text: 'Second message after crash',
      });

      assert.equal(next.status, 202, await next.clone().text());
      await waitFor(
        async () => rig.bodies.join('\n'),
        (text) => text.includes('First message before crash') && text.includes('Second message after crash'),
      );
      await rig.settled(session.id);

      // If the original client still retries the lost message later, it gets its original receipt without running twice.
      const beforeReplay = rig.bodies.length;

      const replay = await message(rig, session.id, {
        operationId: lost.operationId,
        mode: 'followUp',
        text: 'First message before crash',
      });

      assert.equal(replay.status, 202);
      assert.equal(OperationReceipt.parse(await replay.json()).runId, lost.runId);
      assert.equal(rig.bodies.length, beforeReplay);
    } finally {
      await rig.close();
    }
  },
);

test(
  'an unresolved message whose upload is gone is withdrawn, and the next message runs alone',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const lost = await seedLost(rig, session, { mode: 'followUp', attachments: [crypto.randomUUID()] });

      const next = await message(rig, session.id, {
        operationId: crypto.randomUUID(),
        mode: 'followUp',
        text: 'Second message after crash',
      });

      assert.equal(next.status, 202, await next.clone().text());
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      assert.equal(rig.bodies.join('\n').includes('First message before crash'), false, 'the lost message never ran');

      const receipt = await rig.api(`/v1/sessions/${session.id}/operations/${lost.operationId}`);
      assert.equal(receipt.status, 404);
      assert.equal(ApiError.parse(await receipt.json()).error.code, 'operation_not_found');
    } finally {
      await rig.close();
    }
  },
);

test(
  'an unresolved reject-mode message is withdrawn when the session is busy, and the run it interrupted shows again',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const running = await rig.accepted(await rig.send(session.id, 'go', undefined, rig.bash('sleep 30')));
      await waitFor(
        async () => rig.requests('POST', /\/commands$/).length,
        (count) => count >= 1,
      );
      await seedLost(rig, session, { mode: 'reject' });

      // The next request finds the session busy: the saved message is withdrawn like any refused one, and so is this one.
      const next = await message(rig, session.id, {
        operationId: crypto.randomUUID(),
        mode: 'reject',
        text: 'Second message after crash',
      });

      assert.equal(next.status, 409, await next.clone().text());
      assert.equal(ApiError.parse(await next.json()).error.code, 'session_busy');

      // No longer uncertain, and the conversation's current message is the running one again.
      const after = await rig.session(session.id);
      assert.deepEqual(after.run, { kind: 'running', runId: running.runId });
      assert.equal(rig.bodies.join('\n').includes('First message before crash'), false, 'the lost message never ran');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a retry after the model changed gets its first receipt, whether the message ran or was only saved',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();

      const switchModel = async (id: string) => {
        const model = { provider: 'anthropic', id, effort: 'low' };
        const changed = await callApi(rig.base(), `/v1/sessions/${session.id}`, 'PATCH', { model });
        assert.equal(changed.status, 200, await changed.clone().text());
      };

      const sent = { operationId: crypto.randomUUID(), mode: 'followUp', text: 'Ran before the switch' };
      const first = await message(rig, session.id, sent);
      assert.equal(first.status, 202, await first.clone().text());
      const receipt = OperationReceipt.parse(await first.json());
      await rig.settled(session.id);

      await switchModel('claude-opus-5-5');
      const ran = rig.bodies.length;
      const retried = await message(rig, session.id, sent);
      assert.equal(retried.status, 202, await retried.clone().text());
      assert.deepEqual(OperationReceipt.parse(await retried.json()), receipt);
      assert.equal(rig.bodies.length, ran, 'the retry runs nothing');

      // Saved but never handed to Pi, as a crash between the two leaves it: the retry finishes it once.
      const lost = await seedLost(rig, session, { mode: 'followUp' });
      await switchModel('claude-haiku-5-5');

      const finished = await message(rig, session.id, {
        operationId: lost.operationId,
        mode: 'followUp',
        text: 'First message before crash',
      });

      assert.equal(finished.status, 202, await finished.clone().text());
      assert.equal(OperationReceipt.parse(await finished.json()).runId, lost.runId);
      await rig.settled(session.id);
      assert.equal(rig.bodies.filter((body) => body.includes('First message before crash')).length, 1);
    } finally {
      await rig.close();
    }
  },
);
