import assert from 'node:assert/strict';
import test from 'node:test';

import { atRest, lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { askKey, askQuestion, type Call, refusal, waitFor } from '../support/rig.ts';

/** What the model reads back from one tool call. */
async function result(rig: Rig, id: string, call: Call) {
  await rig.run(id, 'Ask', call);

  return rig.lastResult();
}

/** Copies the session's one request of a kind until `count` are open. */
function fill(rig: Rig, id: string, kind: 'question' | 'secret', count: number) {
  const field = kind === 'question' ? '$.question.id' : '$.request.id';
  const { sql } = rig.services().db;

  for (let copy = 1; copy < count; copy++)
    sql
      .query(
        `INSERT INTO follow_ups (session_id, kind, id, record, owed)
         SELECT session_id, kind, $copy, json_set(record, '${field}', $copy), owed
         FROM follow_ups WHERE session_id = $session AND kind = $kind LIMIT 1`,
      )
      .run({ copy: crypto.randomUUID(), session: id, kind });
}

test('at most 80 questions and 20 key requests wait at once, and the agent is told so', async () => {
  await using rig = await lifecycleRig();

  await rig.api('/v1/environments/dev', {}, 'PUT');
  const { id } = await rig.create('dev');

  for (const { kind, call, most, refusal } of [
    { kind: 'question', call: askQuestion, most: 80, refusal: /80 questions are already waiting for the user/ },
    { kind: 'secret', call: askKey, most: 20, refusal: /20 secret requests are already waiting for the user/ },
  ] as const) {
    assert.equal((await result(rig, id, call()))?.isError, false);
    fill(rig, id, kind, most - 1);
    assert.equal((await result(rig, id, call()))?.isError, false, `the last of ${most}`);
    const refused = await result(rig, id, call());
    assert.equal(refused?.isError, true);
    assert.match(refused.output, refusal);
  }

  const { questions, secretRequests } = await rig.session(id);
  assert.deepEqual([questions.length, secretRequests.length], [80, 20]);
});

test('an answer on its way to the agent holds back a rewind, and one never delivered is delivered after a restart', async () => {
  await using rig = await lifecycleRig({
    KEEPALIVE_INTERVAL_SECONDS: '1',
    SANDBOX_STATE_CACHE_MS: '200',
  });

  const { id, workspace } = await rig.create();
  await result(rig, id, askQuestion());
  const [question] = (await rig.session(id)).questions;
  const [first] = (await rig.history(id)).entries;
  assert.ok(question && first);
  await rig.sandbox(workspace.id, '', undefined, 'DELETE');

  // The answer has to replace the deleted sandbox first, which waits here and then fails.
  const replacing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  rig.setIntercept(async ({ method }) => {
    if (method !== 'PUT') return undefined;
    replacing.resolve();
    await release.promise;

    return new Response('no', { status: 400 });
  });

  const answering = rig.api(`/v1/sessions/${id}/questions/${question.id}`, { decline: true });
  await replacing.promise;
  const refused = await rig.rewindResponse(id, first.id);
  assert.deepEqual(await refusal(refused), { status: 409, code: 'session_not_idle' });
  release.resolve();
  assert.equal((await answering).status, 200, 'the answer is saved all the same');

  // Nothing but the answer it owes makes the restarted server open the chat.
  await atRest(rig, id);
  const asked = rig.bodies.length;
  await rig.restart(async () => rig.setIntercept(() => undefined), { DELIVERY_INTERVAL_MS: '300' });
  await waitFor(() => rig.bodies.length > asked, Boolean);
  assert.match(rig.bodies.at(-1) ?? '', /User declined to answer questions/);
});
