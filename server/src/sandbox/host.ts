/**
 * Path: server/src/sandbox/host.ts
 * Used by: server/src/git/{clone,tools}.ts, server/src/prompts/index.ts, server/src/sandbox/{background,command-lifecycle,command-records,commands,environment,sync}.ts, server/src/sessions/{background,conversations,keep-alive,projection,sandbox-reads,setup,summary,thread,workspace-ready}.ts, server/src/tools/{background,environment,questions,registry,web-output}.ts.
 * Purpose: What tools reach the session through: its stored rows, its sandbox, the account's credentials, and the Pi live doc's tool slots.
 */

import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { LiveDoc, type ToolExecutionApi } from '@earendil-works/pi-durable';

import type { Credentials } from '../credentials.ts';
import type { Env } from '../env.ts';
import type { LocalPiHarness } from '../pi-harness.ts';
import type { Job } from '../scheduler.ts';
import type { SessionStore } from '../session-store.ts';
import type { Workspaces } from '../workspaces/lifecycle.ts';

export type ToolHost = {
  env: Env;
  store: SessionStore;
  workspaces: Workspaces;
  credentials: Credentials;
  harness: LocalPiHarness;
  // Stops commands no tool call owns any more (command-lifecycle.ts).
  reconciler: Job;
};

/** The session's sandbox, resumed if it was stopped. Throws the reason when it can't run. */
export function toolWorkspace({ store, workspaces }: Pick<ToolHost, 'store' | 'workspaces'>): Promise<WorkspaceRecord> {
  return workspaces.binding(store.id, store.requireSession().workspace.id);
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
      id: first,
      parentToolCallId: live.nestedTools?.find((slot) => slot.taskId === api.taskId)?.parentCallId ?? null,
    };
  }, BG);
}
