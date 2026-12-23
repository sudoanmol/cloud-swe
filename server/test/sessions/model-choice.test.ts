import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';
import { z } from 'zod';

import { effortOf } from '../../src/sessions/pi-models.ts';
import { holdModel } from '../support/held-rig.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model } from '../support/rig.ts';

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
  await using rig = await lifecycleRig();

  const session = await rig.create();
  assert.deepEqual(session.model, { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' });

  await rig.run(session.id, 'First');
  assert.deepEqual(requested(rig.bodies.at(-1)), { model: 'claude-sonnet-5-6', effort: 'high' });

  const opus = { provider: 'anthropic', id: 'claude-opus-5-6', effort: 'max' };
  assert.deepEqual((await rig.update(session.id, { model: opus })).model, opus);

  await rig.run(session.id, 'Second');
  assert.deepEqual(requested(rig.bodies.at(-1)), { model: 'claude-opus-5-6', effort: 'max' });

  // A model without an effort keeps the effort; a title rides along.
  const haiku = { provider: 'anthropic', id: 'claude-haiku-5-5' };
  const renamed = await rig.update(session.id, { title: 'Cheaper', model: haiku });
  assert.deepEqual(renamed.model, { provider: 'anthropic', id: 'claude-haiku-5-5', effort: 'max' });
  assert.equal(renamed.title, 'Cheaper');

  // Going back to before the first entry makes a new conversation, which keeps the model and effort.
  const first = (await rig.history(session.id)).entries[0]?.id ?? '';
  const empty = await rig.rewind(session.id, first);
  const moved = await rig.session(session.id);
  assert.equal(moved.activeConversationId, empty.conversationId);
  assert.deepEqual(moved.model, { provider: 'anthropic', id: 'claude-haiku-5-5', effort: 'max' });

  await rig.run(session.id, 'Third', undefined, empty.conversationId);
  assert.deepEqual(requested(rig.bodies.at(-1)), { model: 'claude-haiku-5-5', effort: 'max' });

  // A session created with an explicit effort and repository reports both, while one without has null baseRepo.
  const low = await rig.api('/v1/sessions', {
    operationId: crypto.randomUUID(),
    template: 'base',
    model: { provider: 'anthropic', id: 'claude-opus-5-6', effort: 'low' },
    repo: { url: 'https://github.com/Octo/Hello.git' },
  });

  assert.equal(low.status, 201, await low.clone().text());
  const created = CreateSessionResponse.parse(await low.json()).session;
  assert.deepEqual(created.model, { provider: 'anthropic', id: 'claude-opus-5-6', effort: 'low' });

  assert.deepEqual((await rig.row(created.id))?.baseRepo, {
    url: 'https://github.com/octo/hello',
    name: 'octo/hello',
  });
  assert.equal((await rig.row(session.id))?.baseRepo, null);
});

test('a model change reaches the next model request of a run already going', async () => {
  await using rig = await lifecycleRig();
  const { call, release } = holdModel(rig);

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Run a command'));
    const first = await call(0);
    assert.deepEqual(requested(first.body), { model: 'claude-sonnet-5-6', effort: 'high' });

    // The run is waiting on the model; its tool call comes back after the change.
    const opus = { provider: 'anthropic', id: 'claude-opus-5-6', effort: 'xhigh' };
    await rig.update(session.id, { model: opus });
    assert.equal((await rig.session(session.id)).run.kind, 'running');
    first.finish(modelAnswer(model.id, [rig.bash('true')]));

    const second = await call(1);
    assert.deepEqual(requested(second.body), { model: 'claude-opus-5-6', effort: 'xhigh' });
    second.finish();
    assert.equal((await rig.settled(session.id)).run.kind, 'completed');
  } finally {
    release();
  }
});

test('an effort outside the protocol is corruption, never read as another', () => {
  assert.equal(effortOf('max'), 'max');
  assert.throws(() => effortOf('off'));
  assert.throws(() => effortOf(''));
});
