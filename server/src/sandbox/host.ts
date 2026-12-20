/**
 * Path: server/src/sandbox/host.ts
 * Used by: server/src/git/{access,clone,tools}.ts, server/src/prompts/{index,project-context}.ts, server/src/sandbox/{background,command-lifecycle,command-records,commands,egress,environment}.ts, server/src/sessions/{background,conversations,keep-alive,projection,sandbox-reads,setup,summary,thread,workspace-ready}.ts, server/src/tools/{background,environment,questions,registry,web-output}.ts.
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

type Woken = { ok: true; workspace: WorkspaceRecord } | { ok: false; reason: 'limit' | 'expired' | 'unavailable' };

/**
 * Client activity, the one path for anything the app opens that needs the sandbox: wakes a stopped sandbox under the
 * cap, runs `work` on it, then sets its deadline to the idle TTL from now. The renew comes after the work because the
 * work's own E2B connect leaves a longer default deadline. A Catalog that can't be reached reads as `unavailable`.
 */
export async function withClientActivity<T>(
  host: ToolHost,
  work: (workspace: WorkspaceRecord) => Promise<T>,
): Promise<{ ok: true; value: T } | Extract<Woken, { ok: false }>> {
  const session = await requireSession(host.storage);
  const catalog = catalogStub(host.env);
  let woken: Woken;

  try {
    woken = await catalog.clientActivity(session.id, session.workspace.id);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }

  if (!woken.ok) return woken;

  try {
    return { ok: true, value: await work(WorkspaceRecord.parse(woken.workspace)) };
  } finally {
    // The sandbox keeps the deadline it had when this fails; the answer doesn't depend on it.
    await catalog.clientActivityDone(session.id, session.workspace.id).catch(() => undefined);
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
