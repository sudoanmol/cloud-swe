/**
 * Path: server/test/model-choice.test.ts
 * Used by: pnpm test.
 * Purpose: A session's model and thinking effort: the default at creation, a change between messages through PATCH, and what Pi then sends to Anthropic.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, ListSessionsResponse, Session } from '@cloud-swe/protocol';
import type { AgentChange } from '@earendil-works/pi-durable';
import type { Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import { chooseModel, effortOf } from '../src/sessions/models.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { type Call, callApi, type Json, model, waitFor } from './rig.ts';

// The request's model, and the effort Pi asks for: the last of its effort-only system messages.
const ModelRequest = z.object({
  model: z.string(),
  messages: z.array(z.looseObject({ role: z.string(), output_config: z.object({ effort: z.string() }).optional() })),
});

function requested(body: string | undefined) {
  const { model, messages } = ModelRequest.parse(JSON.parse(body ?? ''));

  return { model, effort: messages.at(-1)?.output_config?.effort };
}

test('a session runs at high effort until a PATCH picks another model or effort, from the next model request', async () => {
  const rig = await lifecycleRig();

  try {
    const session = await rig.create();
    assert.deepEqual(session.model, { provider: 'anthropic', id: 'claude-sonnet-5-5', effort: 'high' });

    await rig.accepted(await rig.send(session.id, 'First'));
    await rig.settled(session.id);
    assert.deepEqual(requested(rig.bodies.at(-1)), { model: 'claude-sonnet-5-5', effort: 'high' });

    const patch = (body: Json) => callApi(rig.base(), `/v1/sessions/${session.id}`, 'PATCH', body);
    const opus = { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'max' };
    const changed = await patch({ model: opus });
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.deepEqual(Session.parse(await changed.json()).model, opus);

    await rig.accepted(await rig.send(session.id, 'Second'));
    await rig.settled(session.id);
    assert.deepEqual(requested(rig.bodies.at(-1)), { model: 'claude-opus-5-5', effort: 'max' });

    // A model without an effort keeps the effort; a title rides along.
    const haiku = await patch({ title: 'Cheaper', model: { provider: 'anthropic', id: 'claude-haiku-5-5' } });
    assert.equal(haiku.status, 200);
    const renamed = Session.parse(await haiku.json());
    assert.deepEqual(renamed.model, { provider: 'anthropic', id: 'claude-haiku-5-5', effort: 'max' });
    assert.equal(renamed.title, 'Cheaper');

    const refusals: Json[] = [
      { model: { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'off' } },
      { model: { provider: 'anthropic', id: 'claude-sonnet-5' } },
      {},
    ];

    for (const bad of refusals) {
      const refused = await patch(bad);
      assert.equal(refused.status, 400, JSON.stringify(bad));
      assert.equal(ApiError.parse(await refused.json()).error.code, 'invalid_request');
    }

    // Going back to before the first entry makes a new conversation, which keeps the model and effort.
    const first = (await rig.history(session.id)).entries[0]?.id ?? '';
    const empty = await rig.rewind(session.id, first);
    const moved = await rig.session(session.id);
    assert.equal(moved.activeConversationId, empty.conversationId);
    assert.deepEqual(moved.model, { provider: 'anthropic', id: 'claude-haiku-5-5', effort: 'max' });

    await rig.accepted(await rig.send(session.id, 'Third', undefined, undefined, empty.conversationId));
    await rig.settled(session.id);
    assert.deepEqual(requested(rig.bodies.at(-1)), { model: 'claude-haiku-5-5', effort: 'max' });
  } finally {
    await rig.close();
  }
});

test('a session is created with the effort it asks for, its list row names its repo, and an unknown model is refused', async () => {
  const rig = await lifecycleRig();

  try {
    const create = (body: Record<string, Json>) =>
      callApi(rig.base(), '/v1/sessions', 'POST', { operationId: crypto.randomUUID(), template: 'base', ...body });

    const low = await create({
      model: { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'low' },
      repo: { url: 'https://github.com/Octo/Hello.git' },
    });

    assert.equal(low.status, 201, await low.clone().text());
    const { session } = z.object({ session: Session }).parse(await low.json());
    assert.deepEqual(session.model, { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'low' });

    const listed = async () => ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions;
    const [row] = await listed();
    assert.deepEqual(row?.baseRepo, { url: 'https://github.com/octo/hello', name: 'octo/hello' });

    // A session without a repository has none on its row.
    await rig.create();
    assert.equal((await listed()).find((summary) => summary.id !== session.id)?.baseRepo, null);

    const unknown = await create({ model: { provider: 'anthropic', id: 'claude-opus-4-8' } });
    assert.equal(unknown.status, 400);
  } finally {
    await rig.close();
  }
});

test('a model change reaches the next model request of a run already going', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig();
  const held: Array<{ body: string; finish: (calls?: Call[]) => void }> = [];

  rig.setAnswer(
    (body, request) =>
      new Promise<WorkerResponse>((resolve) => {
        const finish = (calls: Call[] = []) => resolve(modelAnswer(model.id, calls));
        held.push({ body, finish });
        request.signal.addEventListener('abort', () => finish(), { once: true });
      }),
  );

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Run a command'));
    const first = await waitFor(async () => held[0]);
    assert.deepEqual(requested(first.body), { model: 'claude-sonnet-5-5', effort: 'high' });

    // The run is waiting on the model; its tool call comes back after the change.
    const opus = { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'xhigh' };
    const changed = await callApi(rig.base(), `/v1/sessions/${session.id}`, 'PATCH', { model: opus });
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.equal((await rig.session(session.id)).run.kind, 'running');
    first.finish([rig.bash('true')]);

    const second = await waitFor(async () => held[1]);
    assert.deepEqual(requested(second.body), { model: 'claude-opus-5-5', effort: 'xhigh' });
    second.finish();
    assert.equal((await rig.settled(session.id)).run.kind, 'completed');
  } finally {
    for (const pending of held) pending.finish();
    await rig.close();
  }
});

test('a model change without an effort writes the effort the conversation holds', async () => {
  const written: AgentChange[] = [];

  const fake = {
    agent: async () => ({ thinkingLevel: 'xhigh' }),
    configure: async (change: AgentChange) => {
      written.push(change);
    },
  };

  await chooseModel(fake, { provider: 'anthropic', id: 'claude-haiku-5-5' });
  await chooseModel(fake, { provider: 'anthropic', id: 'claude-haiku-5-5', effort: 'low' });

  assert.deepEqual(written, [
    { model: { provider: 'anthropic', modelId: 'claude-haiku-5-5' }, thinkingLevel: 'xhigh' },
    { model: { provider: 'anthropic', modelId: 'claude-haiku-5-5' }, thinkingLevel: 'low' },
  ]);
});

test('an effort outside the protocol is corruption, never read as another', () => {
  assert.equal(effortOf('max'), 'max');
  assert.throws(() => effortOf('off'));
  assert.throws(() => effortOf(''));
});
