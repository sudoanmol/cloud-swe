/**
 * Path: server/src/sessions/subagent-host.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: What the subagent tool reaches in the session: the one admission and cancellation paths for agents, Pi's settlement of a message, notices, thread reads and activity, and the passive report of a user's message to a worker.
 */

import {
  CancelRunRequest,
  type CancelRunResponse,
  type OperationReceipt,
  type SubmitMessageRequest,
} from '@cloud-swe/protocol';
import { ShellInput } from '@cloud-swe/protocol/tools';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { LiveDoc } from '@earendil-works/pi-durable';

import { failure, type Result } from '../errors.ts';
import { deterministicUuid } from '../ids.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { readCancellation, requireSession, threadById, threadOfConversation } from '../thread-store.ts';
import { reportUserMessage, type reporterTask, type SubagentHost } from '../tools/subagent-tasks.ts';
import { confirmCancellation } from './cancellation.ts';
import type { MessageOrigin } from './messages.ts';
import { writeNotice } from './notice.ts';
import { openConversation, requireConversation } from './pi.ts';
import { conversationCommands, threadProjection } from './projection.ts';

/** The Session DO's own admission and cancellation, so an agent's request passes every check a client's does. */
export type SessionPaths = {
  admit: (
    conversationId: string,
    request: SubmitMessageRequest,
    origin: MessageOrigin,
  ) => Promise<Result<OperationReceipt>>;
  cancel: (conversationId: string, request: CancelRunRequest) => Promise<Result<CancelRunResponse>>;
  publish: () => void;
};

/**
 * The normal cancellation of a thread's current run under `operationId`. A retry of the same ID repeats the request it
 * first made, so it never reaches for a newer run.
 */
async function stopThread(
  host: ToolHost,
  cancel: SessionPaths['cancel'],
  threadId: string,
  operationId: string,
): Promise<'stopped' | 'idle' | 'unconfirmed'> {
  const thread = await threadProjection(host, threadId);
  const saved = await readCancellation(host.storage, operationId);

  if (!thread || (!saved && !('runId' in thread.run))) return 'idle';
  const runId = 'runId' in thread.run ? thread.run.runId : undefined;

  const request = CancelRunRequest.parse(saved?.request ?? { operationId, runId, includeSubagents: false });
  const result = await cancel(saved?.receipt.conversationId ?? thread.activeConversationId, request);

  if (result.ok) return 'stopped';

  return result.code === 'run_not_active' ? 'idle' : 'unconfirmed';
}

/**
 * A cancellation, and with `includeSubagents` the normal cancellation of every subagent the thread started, found in
 * the stored session rather than Pi's ownership tree, which a rewind detaches. Unconfirmed unless every one stopped,
 * and its receipt reads the same way until then.
 */
export async function cancelWithSubagents(
  host: ToolHost,
  cancel: SessionPaths['cancel'],
  conversationId: string,
  request: CancelRunRequest,
): Promise<Result<CancelRunResponse>> {
  const own = await cancel(conversationId, request);

  if (!request.includeSubagents || (!own.ok && own.code !== 'cancel_unconfirmed')) return own;
  const session = await requireSession(host.storage);
  const parent = threadOfConversation(session, conversationId);

  const stopped = await Promise.all(
    session.threads
      .filter((thread) => thread.parentThreadId === parent.id)
      .map(async ({ id }) =>
        stopThread(host, cancel, id, await deterministicUuid(`cancel:${request.operationId}:${id}`)),
      ),
  );

  if (!own.ok || stopped.includes('unconfirmed')) return own.ok ? failure('cancel_unconfirmed') : own;
  await confirmCancellation(host.storage, request.operationId);

  return own;
}

/** Each unfinished tool call of the thread's active conversation, with its command for a shell call. */
async function activity(host: ToolHost, threadId: string): Promise<string[]> {
  const stored = threadById(await requireSession(host.storage), threadId);

  if (!stored) return [];
  const conversation = await requireConversation(host.harness, stored.conversationId);
  const live = await (await host.harness.pi()).snapshot(LiveDoc, conversation.id, BG);
  const commands = await conversationCommands(host, stored.conversationId);

  return (live?.tools ?? [])
    .filter((slot) => slot.status !== 'done')
    .map((slot) => {
      const intent = commands.find((command) => command.nativeTaskId === slot.taskId)?.intent;
      const shell = intent === undefined ? undefined : ShellInput.safeParse(JSON.parse(intent));

      return shell?.success ? `${slot.name} \`${shell.data.command.slice(0, 200)}\`` : slot.name;
    });
}

export function subagentHost(host: ToolHost, paths: SessionPaths): SubagentHost {
  return {
    storage: host.storage,
    admit: (conversationId, request, from) => paths.admit(conversationId, request, { source: 'agent', from }),
    async settled(conversationId, operationId, context) {
      const conversation = await openConversation(host.harness, conversationId);

      if (!conversation) return undefined;
      const record = await (await host.harness.storage()).submissionByRequest(conversation.id, operationId, context);
      const submission = record && (await (await host.harness.pi()).submission(record.id, context));

      return submission?.wait(context);
    },
    notice: (conversationId, key, text) => writeNotice(host.harness, conversationId, key, text),
    thread: (threadId) => threadProjection(host, threadId),
    cancel: (threadId, operationId) => stopThread(host, paths.cancel, threadId, operationId),
    activity: (threadId) => activity(host, threadId),
    changed: paths.publish,
  };
}

/**
 * A user's message admitted to a worker: its parent hears the outcome as a notice on its next turn, and no run starts
 * for it. Once per message, a retry included.
 */
export async function reportToParent(
  host: ToolHost,
  Reporter: ReturnType<typeof reporterTask>,
  receipt: OperationReceipt,
  request: SubmitMessageRequest,
) {
  const thread = threadOfConversation(await requireSession(host.storage), receipt.conversationId);

  if (thread.kind !== 'subagent' || thread.parentThreadId === null) return;

  const input = {
    from: thread.parentThreadId,
    to: thread.id,
    message: request.text,
    mode: request.mode === 'followUp' ? 'followUp' : 'steer',
    kind: 'message',
    passive: { operationId: request.operationId },
  } as const;

  await reportUserMessage(await host.harness.pi(), Reporter, input, receipt.conversationId, BG);
}
