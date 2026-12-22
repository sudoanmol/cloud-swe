/**
 * Path: server/test/held-rig.ts
 * Used by: server/test/{ended-run.test,withdraw-input.test}.ts.
 * Purpose: A shared rig whose model requests are held until the test finishes each one, creating fresh sessions without starting another server.
 */

import assert from 'node:assert/strict';

import { OperationReceipt } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { model, waitFor } from './rig.ts';

export type Mode = 'steer' | 'followUp';

type HeldCall = { body: string; finish: (answer?: Response) => void };

/** A rig whose model answers are held until the test finishes each one, supporting multiple sequential sessions. */
export async function heldRig() {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '10' });
  const calls: HeldCall[] = [];

  rig.setAnswer(
    (body, request) =>
      new Promise<Response>((resolve) => {
        const finish = (answer?: Response) => resolve(answer ?? modelAnswer(model.id));
        calls.push({ body, finish });
        request.signal.addEventListener('abort', () => finish(), { once: true });
      }),
  );

  const open = async () => {
    calls.length = 0;
    const session = await rig.create();
    const path = `/v1/sessions/${session.id}/conversations/1`;

    return {
      rig,
      calls,
      sessionId: session.id,
      call: (index: number) => waitFor(async () => calls[index]),
      getSession: () => rig.session(session.id),
      send: async (text: string, mode: Mode | 'reject' = 'reject') => {
        const response = await rig.api(path + '/messages', { operationId: crypto.randomUUID(), text, mode });
        assert.equal(response.status, 202, await response.clone().text());

        return OperationReceipt.parse(await response.json());
      },
      cancel: (receipt: OperationReceipt) =>
        rig.api(path + '/cancel', { operationId: crypto.randomUUID(), runId: receipt.runId }),
    };
  };

  return {
    open,
    close: async () => {
      for (const pending of calls) pending.finish();
      await rig.close();
    },
  };
}
