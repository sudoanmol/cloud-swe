import assert from 'node:assert/strict';
import test from 'node:test';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { refusal } from '../support/rig.ts';

test('a full input queue is refused as input_queue_full, and a cancel withdraws all of it', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const busy = await rig.accepted(await rig.send(session.id, 'busy', undefined, rig.bash('sleep 60')));

  let refused: Response | undefined;
  let operationId = '';
  let queued = 0;

  while (!refused && queued < 120) {
    operationId = crypto.randomUUID();

    const response = await rig.submit(session.id, { operationId, text: `queued ${queued}`, mode: 'followUp' });

    if (response.status === 202) queued++;
    else refused = response;
  }

  assert.ok(refused, 'the queue has a limit');
  assert.deepEqual(await refusal(refused), { status: 409, code: 'input_queue_full' });
  assert.equal((await rig.session(session.id)).pending.length, 100);
  assert.equal(
    (await rig.api(`/v1/sessions/${session.id}/operations/${operationId}`)).status,
    404,
    'nothing was admitted',
  );

  const { restoredMessages } = await rig.cancelled(await rig.cancel(session.id, busy.runId));
  assert.equal(restoredMessages.length, queued);
  assert.deepEqual((await rig.session(session.id)).pending, []);
});
