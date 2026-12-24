import assert from 'node:assert/strict';
import test from 'node:test';

import { OperationId, RunId } from '@cloud-swe/protocol';

import { CommandOperation, saveCommand } from '../../src/commands/records.ts';
import { Inputs } from '../../src/harness/inputs.ts';
import { cancellationScope } from '../../src/sessions/cancellation.ts';
import { storedSession, transcriptOf } from '../support/fakes.ts';

/** A stored conversation, whose messages are placed or left waiting by hand. */
function conversation() {
  const store = storedSession();
  const transcript = transcriptOf(store);
  const inputs = new Inputs(store.db, store.id, transcript);
  const { conversationId } = store.requireSession();

  const send = () =>
    inputs.add(conversationId, {
      operationId: OperationId.parse(crypto.randomUUID()),
      runId: RunId.parse(crypto.randomUUID()),
      mode: 'followUp',
      from: { kind: 'person' },
      text: 'Go',
      attachments: [],
      notice: null,
    });

  const scope = (runId: string) =>
    cancellationScope({ store, transcript, inputs }, conversationId, runId)?.map((input) => input.runId);

  return { store, inputs, send, scope };
}

test('the run is cancelled with everything behind it, and a waiting message alone', () => {
  const { inputs, send, scope } = conversation();
  const [running, first, second] = [send(), send(), send()];
  inputs.place(running, false);

  assert.deepEqual(scope(running.runId), [running.runId, first.runId, second.runId]);
  assert.deepEqual(scope(second.runId), [second.runId]);

  inputs.settle([running], 'done');
  assert.equal(scope(running.runId), undefined, 'a run that has ended');
  assert.equal(scope(crypto.randomUUID()), undefined, 'one that never was');
});

test('a run that has ended can still be cancelled while a command of it may be going on', () => {
  const { store, inputs, send, scope } = conversation();
  const [ended, waiting] = [send(), send()];
  inputs.place(ended, false);
  inputs.settle([ended], 'cancelled');

  saveCommand(
    store,
    CommandOperation.parse({
      record: {
        kind: 'uncertain',
        identity: { workspaceId: store.requireSession().workspace.id, operationId: crypto.randomUUID() },
        stoppedBy: 'user',
        heartbeat: 0,
        lastSeenAt: 0,
        output: '',
        outputBytes: 0,
      },
      call: { entryId: 1, callId: 'call' },
      messageOperationId: ended.operationId,
      runId: ended.runId,
      startedAt: new Date().toISOString(),
      intent: '{}',
      handedOver: false,
    }),
  );

  assert.deepEqual(scope(ended.runId), [ended.runId, waiting.runId]);
});
