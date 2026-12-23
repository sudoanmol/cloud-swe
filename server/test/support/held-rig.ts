import type { OperationReceipt } from '@cloud-swe/protocol';

import { lifecycleRig, type Rig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { model, waitFor } from './rig.ts';

type HeldCall = { body: string; finish: (answer?: Response) => void };

/** Holds each request to the rig's model until the test finishes it. */
export function holdModel(rig: Rig) {
  const calls: HeldCall[] = [];

  rig.setAnswer(
    (body, request) =>
      new Promise<Response>((resolve) => {
        const finish = (answer?: Response) => resolve(answer ?? modelAnswer(model.id));
        calls.push({ body, finish });
        request.signal.addEventListener('abort', () => finish(), { once: true });
      }),
  );

  return {
    calls,
    call: (index: number) => waitFor(() => calls[index]),
    release: () => {
      for (const held of calls) held.finish();
    },
  };
}

/** A rig with a held model, supporting multiple sequential sessions. */
export async function heldRig() {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '10' });
  const { calls, call, release } = holdModel(rig);

  const open = async () => {
    calls.length = 0;
    const { id } = await rig.create();

    return {
      rig,
      calls,
      call,
      sessionId: id,
      getSession: () => rig.session(id),
      send: async (text: string, mode: 'reject' | 'steer' | 'followUp' = 'reject') =>
        rig.accepted(await rig.submit(id, { text, mode })),
      cancel: (receipt: OperationReceipt, operationId?: string) => rig.cancel(id, receipt.runId, operationId),
    };
  };

  return {
    open,
    async [Symbol.asyncDispose]() {
      release();
      await rig[Symbol.asyncDispose]();
    },
  };
}
