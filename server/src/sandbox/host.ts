/**
 * Path: server/src/sandbox/host.ts
 * Used by: server/src/git/{access,clone,tools}.ts, server/src/prompts/index.ts, server/src/sandbox/{background,command-lifecycle,command-records,commands,egress,environment}.ts, server/src/sessions/{background,conversations,keep-alive,projection,sandbox-reads,setup,summary,thread,workspace-ready}.ts, server/src/tools/{background,environment,questions,registry,web-output}.ts.
 * Purpose: What tools reach the session through: its storage, its sandbox binding, and the Pi live doc's tool slots.
 */

import type { Session } from '@cloud-swe/protocol';
import { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { LiveDoc, type ToolExecutionApi } from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { catalogStub, type Env } from '../env.ts';
import type { PollingJob } from '../polling-job.ts';
import { requireSession } from '../thread-store.ts';

export type ToolHost = {
  env: Env;
  storage: DurableObjectStorage;
  harness: PiHarness;
  reconciler: PollingJob;
};

export async function toolWorkspace(host: ToolHost): Promise<WorkspaceRecord> {
  const session = await requireSession(host.storage);

  // workspaceBinding rejects a mismatched session or workspace.
  return WorkspaceRecord.parse(await catalogStub(host.env).workspaceBinding(session.id, session.workspace.id));
}

/**
 * The binding for client activity: wakes a stopped sandbox under the cap and keeps it awake for the idle TTL. A
 * Catalog that can't be reached reads as `unavailable`.
 */
export async function activeWorkspace(
  host: ToolHost,
): Promise<{ ok: true; workspace: WorkspaceRecord } | { ok: false; reason: 'limit' | 'expired' | 'unavailable' }> {
  const session = await requireSession(host.storage);

  try {
    const woken = await catalogStub(host.env).clientActivity(session.id, session.workspace.id);

    return woken.ok ? { ok: true, workspace: WorkspaceRecord.parse(woken.workspace) } : woken;
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/**
 * The sandbox's binding only when the provider says it runs right now, for background output and stop, which never wake
 * it. The state is read fresh: the cache can still say `running` for a sandbox that just fell asleep.
 */
export async function runningWorkspace(
  host: ToolHost,
): Promise<{ state: Session['workspace']['state'] | 'unreachable'; workspace?: WorkspaceRecord }> {
  const session = await requireSession(host.storage);

  try {
    const found = await catalogStub(host.env).runningWorkspace(session.id, session.workspace.id);

    return { state: found.state, workspace: found.workspace && WorkspaceRecord.parse(found.workspace) };
  } catch {
    return { state: 'unreachable' };
  }
}

/** The tool tasks still running in any of the session's conversations: a command one of them owns is not an orphan. */
export async function liveTaskIds(host: ToolHost): Promise<number[]> {
  const pi = await host.harness.pi();
  const storage = await host.harness.storage();
  let page = await storage.scanConversations({}, 100, undefined, BG);
  const conversations = [...page.items];

  while (page.next !== undefined) {
    page = await storage.scanConversations({}, 100, page.next, BG);
    conversations.push(...page.items);
  }

  return pi.commit(async (tx) => {
    const slots = [];

    for (const { id } of conversations) {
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
