/**
 * Path: server/test/messages.test.ts
 * Used by: bun run test.
 * Purpose: Durable message admission, retries, run state and sanitized provider failure over HTTP, the tools a session offers the model, the session title and its usage.
 */

import assert from 'node:assert/strict';
import { copyFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { ApiError, OperationReceipt, Session } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';
import { calculateCost } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { z } from 'zod';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer, providerError, titleAnswer } from './model-answer.ts';
import { callApi, model, storedText, waitFor } from './rig.ts';
import { TOOL_NAMES } from './tool-names.ts';

const secret = 'test-model-key-never-persist';

const ToolList = z.object({ tools: z.array(z.object({ name: z.string() })) });

test(
  'durable HTTP message admission, retries, run state and sanitized provider failure',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: secret });
    let release: (() => void) | undefined;
    let failProvider = false;
    const wrongKeys: Array<string | null> = [];
    const wrongPaths: string[] = [];

    /** Every request, the title's included, goes out with the session's own key. */
    const noted = (request: Request) => {
      if (request.headers.get('x-api-key') !== secret) wrongKeys.push(request.headers.get('x-api-key'));

      if (new URL(request.url).pathname !== '/v1/messages') wrongPaths.push(new URL(request.url).pathname);
    };

    rig.setTitleAnswer((_body, request) => {
      noted(request);

      return titleAnswer('Say hello');
    });
    rig.setAnswer(async (_body, request) => {
      noted(request);

      if (failProvider) return providerError(401, 'authentication_error', secret);

      await new Promise<void>((resolve) => {
        release = resolve;
      });

      return modelAnswer(model.id);
    });

    try {
      const session = await rig.create();
      const path = `/v1/sessions/${session.id}`;
      const getSession = () => rig.session(session.id);
      const submit = (body: Record<string, string>) => rig.api(path + '/conversations/1/messages', body);
      const input = { operationId: crypto.randomUUID(), text: 'Say hello' };

      assert.equal(session.title, null);
      assert.equal((await submit({ ...input, text: '  ' })).status, 400);
      assert.equal((await submit({ ...input, token: secret })).status, 400);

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
        OperationReceipt.parse(await (await rig.api(path + `/operations/${input.operationId}`)).json()),
        receipt,
      );
      const changed = await submit({ ...input, text: 'different intent' });
      assert.equal(changed.status, 409);
      assert.equal(ApiError.parse(await changed.json()).error.code, 'operation_conflict');
      const busy = await submit({ ...input, operationId: crypto.randomUUID() });
      assert.equal(busy.status, 409);
      assert.equal(ApiError.parse(await busy.json()).error.code, 'session_busy');
      assert.equal((await rig.api(path + `/operations/${crypto.randomUUID()}`)).status, 404);
      assert.equal((await rig.api(path + '/operations/not-an-id')).status, 400);

      (await waitFor(async () => release))();
      const completed = await rig.settled(session.id);
      assert.deepEqual(completed.run, { kind: 'completed', runId: receipt.runId });
      assert.equal(session.updatedAt, session.createdAt);
      assert.ok(Date.parse(completed.updatedAt) > Date.parse(session.createdAt), 'activity moves updatedAt');
      assert.equal(rig.bodies.length, 1, 'same-ID retries admit one native input');

      // The one scripted answer reports 3 input and 5 output tokens; the session prices them at the catalog rate.
      const usage = { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 8 };

      const priced = anthropicProvider()
        .getModels()
        .find((entry) => entry.id === model.id);

      assert.ok(priced);

      const { totalFromProvider, ...cost } = calculateCost(priced, {
        ...usage,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });

      assert.equal(session.usage.totalTokens, 0);
      assert.ok(cost.total > 0);
      assert.equal(totalFromProvider, false, 'the catalog price, as SessionUsage says');
      assert.deepEqual(completed.usage, { ...usage, cost });

      assert.deepEqual(
        ToolList.parse(JSON.parse(rig.bodies[0] ?? '{}'))
          .tools.map((tool) => tool.name)
          // Pi's own stand-in, not a tool the session offers.
          .filter((name) => name !== '__pi_deferred_placeholder__'),
        TOOL_NAMES,
      );

      const renamed = await rig.api(path, { title: '  Greeting  ' }, 'PATCH');
      assert.equal(renamed.status, 200);
      assert.equal(Session.parse(await renamed.json()).title, 'Greeting');

      await rig.restart(undefined, { ANTHROPIC_API_KEY: undefined });
      assert.deepEqual((await getSession()).run, { kind: 'completed', runId: receipt.runId });
      const replay = await submit(input);
      assert.equal(replay.status, 202, 'existing receipts survive credential removal and restart');
      assert.deepEqual(OperationReceipt.parse(await replay.json()), receipt);
      const noKey = { ...input, operationId: crypto.randomUUID() };
      await rig.sandbox(session.workspace.id, '/stop', '{}');

      const refused = await submit(noKey);
      assert.equal(refused.status, 503);
      assert.equal(ApiError.parse(await refused.json()).error.code, 'model_unavailable');
      assert.equal(
        await rig.boxState(session.workspace.id),
        'stopped',
        'a message refused for its model never wakes the sandbox',
      );
      assert.equal(
        (await rig.api(path + `/operations/${noKey.operationId}`)).status,
        404,
        'missing auth reserves no admission',
      );
      assert.equal(rig.bodies.length, 1);

      await rig.restart(undefined, { ANTHROPIC_API_KEY: secret });
      failProvider = true;
      assert.equal((await submit(noKey)).status, 202);
      const failed = await rig.settled(session.id);
      assert.equal(failed.run.kind, 'failed');
      assert.equal(failed.title, 'Greeting');

      const stored = await storedText(rig.dataDir);
      assert.ok(stored.includes(input.text), 'the scan finds the stored message');
      assert.equal(stored.includes(secret), false, 'no database holds the provider secret');
      assert.equal(JSON.stringify(failed).includes(secret), false);
      assert.equal(rig.bodies.length, 2);
      assert.deepEqual(wrongKeys, [], "every model request carries the session's key");
      assert.deepEqual(wrongPaths, [], 'every model request goes to /v1/messages');
    } finally {
      release?.();
      await rig.close();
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

  rig.store(session.id).admitMessage(prepared);
  assert.equal((await rig.session(session.id)).run.kind, 'uncertain');

  return { operationId, runId };
}

const message = (rig: Rig, sessionId: string, body: { operationId: string; mode: string; text: string }) =>
  rig.api(`/v1/sessions/${sessionId}/conversations/1/messages`, body);

test(
  'prepared message intents left unresolved by a crash recover cleanly on the next request or retry',
  { timeout: 120_000 },
  async (t) => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '10' });

    try {
      await t.test(
        'finished automatically when the next message arrives, without re-running on later retry',
        async () => {
          const session = await rig.create();
          const lost = await seedLost(rig, session, { mode: 'followUp' });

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

          const beforeReplay = rig.bodies.length;

          const replay = await message(rig, session.id, {
            operationId: lost.operationId,
            mode: 'followUp',
            text: 'First message before crash',
          });

          assert.equal(replay.status, 202);
          assert.equal(OperationReceipt.parse(await replay.json()).runId, lost.runId);
          assert.equal(rig.bodies.length, beforeReplay);
        },
      );

      await t.test('withdrawn when its upload is gone, letting the next message run alone', async () => {
        const session = await rig.create();
        const beforeBodies = rig.bodies.length;
        const lost = await seedLost(rig, session, { mode: 'followUp', attachments: [crypto.randomUUID()] });

        const next = await message(rig, session.id, {
          operationId: crypto.randomUUID(),
          mode: 'followUp',
          text: 'Second message after crash',
        });

        assert.equal(next.status, 202, await next.clone().text());
        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
        assert.equal(
          rig.bodies.slice(beforeBodies).join('\n').includes('First message before crash'),
          false,
          'the lost message never ran',
        );

        const receipt = await rig.api(`/v1/sessions/${session.id}/operations/${lost.operationId}`);
        assert.equal(receipt.status, 404);
        assert.equal(ApiError.parse(await receipt.json()).error.code, 'operation_not_found');
      });

      await t.test(
        'reject-mode intent withdrawn when the session is busy, surfacing the running run again',
        async () => {
          const session = await rig.create();
          const beforeBodies = rig.bodies.length;
          const commandsBefore = rig.requests('POST', /\/commands$/).length;
          const running = await rig.accepted(await rig.send(session.id, 'go', undefined, rig.bash('sleep 30')));
          await waitFor(
            async () => rig.requests('POST', /\/commands$/).length,
            (count) => count > commandsBefore,
          );
          await seedLost(rig, session, { mode: 'reject' });

          const next = await message(rig, session.id, {
            operationId: crypto.randomUUID(),
            mode: 'reject',
            text: 'Second message after crash',
          });

          assert.equal(next.status, 409, await next.clone().text());
          assert.equal(ApiError.parse(await next.json()).error.code, 'session_busy');

          const after = await rig.session(session.id);
          assert.deepEqual(after.run, { kind: 'running', runId: running.runId });
          assert.equal(
            rig.bodies.slice(beforeBodies).join('\n').includes('First message before crash'),
            false,
            'the lost message never ran',
          );
        },
      );

      await t.test('retry after a model change gets its first receipt, whether ran or only saved', async () => {
        const session = await rig.create();
        const beforeBodies = rig.bodies.length;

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

        await switchModel('claude-opus-5-6');
        const ran = rig.bodies.length;
        const retried = await message(rig, session.id, sent);
        assert.equal(retried.status, 202, await retried.clone().text());
        assert.deepEqual(OperationReceipt.parse(await retried.json()), receipt);
        assert.equal(rig.bodies.length, ran, 'the retry runs nothing');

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
        assert.equal(
          rig.bodies.slice(beforeBodies).filter((body) => body.includes('First message before crash')).length,
          1,
        );
      });
    } finally {
      await rig.close();
    }
  },
);

test('a message a restored backup knows and its chat does not is delivered, once', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig();

  try {
    const { id } = await rig.create();
    await rig.accepted(await rig.send(id, 'In both copies'));
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    // The backup copies the chats before the main database, and a message can arrive in between (deploy/backup.py).
    const chat = join(rig.dataDir, 'sessions', `${id}.db`);
    await rig.restart(() => copyFile(chat, `${chat}.copy`));
    const operationId = crypto.randomUUID();
    await rig.accepted(await rig.send(id, 'In the main database only', operationId));
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    await rig.restart(() => rename(`${chat}.copy`, chat));
    assert.equal((await rig.session(id)).run.kind, 'uncertain');

    for (const _ of [1, 2]) await rig.accepted(await rig.send(id, 'In the main database only', operationId));
    assert.equal((await rig.settled(id)).run.kind, 'completed');
    const sent = (await rig.history(id)).entries.filter((entry) => entry.kind === 'message' && entry.role === 'user');
    assert.equal(sent.length, 2);
  } finally {
    await rig.close();
  }
});
