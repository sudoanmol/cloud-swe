/**
 * Path: server/src/sessions/conversations.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: Going back in a conversation: forks a thread's active conversation just above an entry and moves the thread to the fork, once per operation ID. A subagent's conversation is never rewound, and a parent waits for its workers.
 */

import { RewindReceipt, type RewindRequest, runUnderWay, type Thread } from '@cloud-swe/protocol';
import { RewindOperation } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type { Conversation, EntryId } from '@earendil-works/pi-durable';

import { failure, type Result, success } from '../errors.ts';
import { requestsWorking } from '../follow-ups.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { hasCancellation, hasMessage, readRewind, requireSession, updateThread, writeRewind } from '../thread-store.ts';
import { dropCutRequests } from './cut-requests.ts';
import { writeNotice } from './notice.ts';
import { nativeId, requireConversation } from './pi.ts';
import { threadProjection } from './projection.ts';

// Tools that can change files or Git in the sandbox; codemode's scripts call the others.
const FILE_TOOLS = new Set(['bash', 'bash_background', 'write', 'edit', 'codemode', 'git_clone']);

const FILES_KEPT_NOTICE =
  'The user went back to this point in the conversation. Files and Git in the sandbox were not reverted and may ' +
  'contain changes made after it. Check the current state before relying on memory.';

const IDLE_RUNS: ReadonlySet<Thread['run']['kind']> = new Set(['idle', 'completed', 'cancelled', 'failed']);

/** Pi's ID of the entry the client named, when the conversation shows one by it. */
async function visibleEntry(conversation: Conversation, before: string): Promise<EntryId | undefined> {
  const native = nativeId(before);

  if (native === undefined) return undefined;

  // SAFETY: a positive safe integer is the shape of every Pi entry ID, and the scan answers whether this one is visible.
  const id = native as EntryId;
  const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BG);

  return page.items[0]?.id;
}

/** Whether the entries from `from` on hold a result of a tool that can change files. */
async function cutChangedFiles(conversation: Conversation, from: EntryId): Promise<boolean> {
  const query = { minEntryId: from, order: 'ascending' } as const;
  let page = await conversation.entries(query, 100, undefined, BG);

  for (;;) {
    const ran = page.items.some((entry) =>
      (entry.model ?? []).some((message) => message.role === 'toolResult' && FILE_TOOLS.has(message.toolName)),
    );

    if (ran) return true;

    if (page.next === undefined) return false;
    page = await conversation.entries(query, 100, page.next, BG);
  }
}

/** A conversation holding the entries above `cut`: a fork at the one just above it, or an empty one. */
async function forkAbove(host: ToolHost, conversation: Conversation, cut: EntryId): Promise<Conversation> {
  // SAFETY: only an upper bound for the scan; it need not name an entry.
  const below = (cut - 1) as EntryId;
  const above = await conversation.entries({ maxEntryId: below, order: 'descending' }, 1, undefined, BG);
  const at = above.items[0]?.id;

  if (at !== undefined) return conversation.fork(at, { ownership: { kind: 'ownerless' } }, BG);

  // Nothing above the cut to fork at. A fork carries the whole agent configuration; a new conversation gets the model,
  // the one thing a session configures (see SessionThread.initialize). Copy more here if a session ever sets more.
  const { model } = await conversation.agent(BG);

  if (!model) throw new Error('Missing Pi binding');

  return (await host.harness.pi()).createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: model.provider, modelId: model.modelId } } },
    BG,
  );
}

/** Whether a subagent of the thread has a run under way or input pending: a rewind waits for its workers too. */
async function childWorking(host: ToolHost, threadId: string): Promise<boolean> {
  const { threads } = await requireSession(host.storage);
  const children = threads.filter((thread) => thread.parentThreadId === threadId);
  const shown = await Promise.all(children.map((child) => threadProjection(host, child.id)));

  return shown.some(
    (child) => child && (runUnderWay(child.run) || child.run.kind === 'uncertain' || child.pending.length > 0),
  );
}

/** Called under the Session DO's admission gate, with the thread that owns `conversationId` as it is now. */
export async function rewind(
  host: ToolHost,
  thread: Thread,
  conversationId: string,
  request: RewindRequest,
): Promise<Result<RewindReceipt>> {
  const { storage } = host;
  const { operationId, before } = request;

  if ((await hasMessage(storage, operationId)) || (await hasCancellation(storage, operationId)))
    return failure('operation_conflict');

  // Before every check below: a retry gets its receipt though the conversation it named is no longer active.
  const saved = await readRewind(storage, operationId);

  if (saved) {
    const same = saved.request.conversationId === conversationId && saved.request.before === before;

    return same ? success(RewindReceipt.parse(saved.receipt)) : failure('operation_conflict');
  }

  // A worker's conversation is its whole history with its parent, which reports and tasks refer to.
  if (thread.kind === 'subagent') return failure('conversation_not_rewindable');

  if (conversationId !== thread.activeConversationId) return failure('conversation_not_active');

  // Idle means nothing is under way: no run or queued message, no compaction, no request being decided or delivered,
  // and nothing Pi itself still counts as running. A request that only waits on the user is not work.
  const idle =
    IDLE_RUNS.has(thread.run.kind) &&
    thread.pending.length === 0 &&
    thread.compaction === null &&
    !requestsWorking(storage) &&
    !(await host.harness.session(conversationId).busy()) &&
    !(await childWorking(host, thread.id));

  if (!idle) return failure('session_not_idle');
  const conversation = await requireConversation(host.harness, conversationId);
  const cut = await visibleEntry(conversation, before);

  if (cut === undefined) return failure('entry_not_found');

  // A crash from here to the transaction leaves a fork nothing points at, and a retry makes another. Nothing lists
  // conversations, so it is unreachable. If something ever does, write the operation ID inside the fork's commit and
  // look it up before forking.
  const fork = await forkAbove(host, conversation, cut);
  const forkId = String(fork.id);

  if (await cutChangedFiles(conversation, cut))
    await writeNotice(host.harness, forkId, `rewind:${operationId}`, FILES_KEPT_NOTICE);

  const operation = RewindOperation.parse({
    request: { operationId, conversationId, before },
    receipt: {
      operationId,
      sessionId: thread.sessionId,
      conversationId: forkId,
      action: 'rewind_conversation',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    },
  });

  await storage.transaction(async (tx) => {
    await writeRewind(tx, operation);
    await updateThread(tx, thread.id, (stored) => ({
      ...stored,
      conversationId: forkId,
      rewoundAt: operation.receipt.acceptedAt,
    }));
    await dropCutRequests(tx, Number(before));
  });

  return success(RewindReceipt.parse(operation.receipt));
}
