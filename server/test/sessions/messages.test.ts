import assert from 'node:assert/strict';
import test from 'node:test';

import { OperationReceipt } from '@cloud-swe/protocol';
import { calculateCost } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { z } from 'zod';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer, providerError, titleAnswer } from '../support/model-answer.ts';
import { model, refusal, storedText, waitFor } from '../support/rig.ts';
import { TOOL_NAMES } from '../support/tool-names.ts';

const secret = 'test-model-key-never-persist';

// pi-ai adds a deferred placeholder, which the model never sees.
const ToolList = z.object({ tools: z.array(z.object({ name: z.string(), defer_loading: z.boolean().optional() })) });

test('durable HTTP message admission, retries, run state and sanitized provider failure', async () => {
  await using rig = await lifecycleRig({ ANTHROPIC_API_KEY: secret });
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
    const submit = (body: Parameters<Rig['submit']>[1] & { token?: string }) => rig.submit(session.id, body);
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
    assert.deepEqual(await refusal(changed), { status: 409, code: 'operation_conflict' });
    const busy = await submit({ ...input, operationId: crypto.randomUUID() });
    assert.deepEqual(await refusal(busy), { status: 409, code: 'session_busy' });
    assert.equal((await rig.api(path + `/operations/${crypto.randomUUID()}`)).status, 404);
    assert.equal((await rig.api(path + '/operations/not-an-id')).status, 400);

    (await waitFor(async () => release))();
    const completed = await rig.settled(session.id);
    assert.deepEqual(completed.run, { kind: 'completed', runId: receipt.runId });
    assert.equal(session.updatedAt, session.createdAt);
    assert.ok(Date.parse(completed.updatedAt) > Date.parse(session.createdAt), 'activity moves updatedAt');
    assert.equal(rig.bodies.length, 1, 'same-ID retries admit one message');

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
      ToolList.parse(JSON.parse(rig.bodies[0] ?? '{}')).tools.flatMap((tool) =>
        tool.defer_loading ? [] : [tool.name],
      ),
      TOOL_NAMES,
    );

    assert.equal((await rig.update(session.id, { title: '  Greeting  ' })).title, 'Greeting');

    await rig.restart(undefined, { ANTHROPIC_API_KEY: undefined });
    assert.deepEqual((await getSession()).run, { kind: 'completed', runId: receipt.runId });
    const replay = await submit(input);
    assert.equal(replay.status, 202, 'existing receipts survive credential removal and restart');
    assert.deepEqual(OperationReceipt.parse(await replay.json()), receipt);
    const noKey = { ...input, operationId: crypto.randomUUID() };
    await rig.sandbox(session.workspace.id, '/stop', '{}');

    const refused = await submit(noKey);
    assert.deepEqual(await refusal(refused), { status: 503, code: 'model_unavailable' });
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
  }
});

test('a retry after a model change gets its first receipt and runs nothing', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  const sent = { operationId: crypto.randomUUID(), mode: 'followUp', text: 'Ran before the switch' };
  const receipt = await rig.accepted(await rig.submit(id, sent));
  await rig.settled(id);

  await rig.update(id, { model: { provider: 'anthropic', id: 'claude-opus-5-6', effort: 'low' } });
  assert.deepEqual(await rig.accepted(await rig.submit(id, sent)), receipt);
  assert.equal((await rig.session(id)).run.kind, 'completed');
  assert.equal(rig.bodies.length, 1);
});
