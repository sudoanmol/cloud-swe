import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { LiveDoc, type ToolExecutionApi } from '@earendil-works/pi-durable';

import type { Credentials } from '../account/credentials.ts';
import type { Env } from '../env.ts';
import type { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import type { LocalPiHarness } from './pi-harness.ts';
import type { SessionStore } from './session-store.ts';

export type ToolHost = {
  env: Env;
  store: SessionStore;
  workspaces: Workspaces;
  credentials: Credentials;
  harness: LocalPiHarness;
  // Stops commands no tool call owns any more (commands/interrupt.ts).
  reconciler: Job;
};

/**
 * The session's sandbox, waited for while it is being made, and resumed if it was stopped. Throws the reason when it
 * can't run. A tool passes its abort signal, so a stopped run doesn't wait.
 */
export function toolWorkspace(
  { store, workspaces }: Pick<ToolHost, 'store' | 'workspaces'>,
  signal?: AbortSignal,
): Promise<Sandbox> {
  return workspaces.binding(store.id, store.requireSession().workspace.id, signal);
}

/** The tool tasks still running in any of the session's conversations: a command one of them owns is not an orphan. */
export async function liveTaskIds(host: Pick<ToolHost, 'harness'>): Promise<number[]> {
  const pi = await host.harness.pi();
  const conversations = await host.harness.conversationIds();

  return pi.commit(async (tx) => {
    const slots = [];

    for (const id of conversations) {
      const live = await tx.doc(LiveDoc, id);
      slots.push(...(live.tools ?? []), ...(live.nestedTools ?? []));
    }

    return slots
      .filter((slot) => slot.status !== 'done')
      .flatMap((slot) => (slot.taskId === undefined ? [] : [Number(slot.taskId)]));
  }, BG);
}

/** The Pi input whose run made this tool call, and the call that nested it, if any. */
export function runBinding(api: ToolExecutionApi) {
  return api.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, api.conversationId);
    const first = live.run?.inputs[0];

    if (!first) throw new Error('Missing native run binding');

    return {
      inputId: first,
      parentToolCallId: live.nestedTools?.find((slot) => slot.taskId === api.taskId)?.parentCallId ?? null,
    };
  }, BG);
}
