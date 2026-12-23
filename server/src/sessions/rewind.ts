import { RewindReceipt, type RewindRequest, type Session } from '@cloud-swe/protocol';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type { Conversation, EntryId } from '@earendil-works/pi-durable';

import { requestsWorking } from '../core/follow-ups.ts';
import { everyItem, nativeId } from '../core/pi-harness.ts';
import { RewindOperation } from '../core/session-store.ts';
import { secretRequests } from '../environments/secret-requests.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { questions } from '../tools/questions.ts';
import type { MessageHost } from './messages.ts';
import { writeNotice } from './notice.ts';
import { forgetMessages } from './search.ts';

// Tools that can change files or Git in the sandbox; codemode's scripts call the others.
const FILE_TOOLS = new Set(['bash', 'bash_background', 'write', 'edit', 'git_clone', 'codemode']);

const FILES_KEPT_NOTICE =
  'The user went back to this point in the conversation. Files and Git in the sandbox were not reverted and may ' +
  'contain changes made after it. Check the current state before relying on memory.';

const IDLE_RUNS: ReadonlySet<Session['run']['kind']> = new Set(['idle', 'completed', 'cancelled', 'failed']);

/** Pi's ID of the entry the client named, when the conversation shows one by it. */
async function visibleEntry(conversation: Conversation, before: string): Promise<EntryId | undefined> {
  const native = nativeId(before);

  if (native === undefined) return undefined;

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- any positive safe integer is a well-formed ID; the scan says whether it is visible.
  const id = native as EntryId;
  const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BG);

  return page.items[0]?.id;
}

/** Whether the entries from `from` on hold a result of a tool that can change files. */
async function cutChangedFiles(conversation: Conversation, from: EntryId): Promise<boolean> {
  for await (const { model = [] } of everyItem((after) =>
    conversation.entries({ minEntryId: from, order: 'ascending' }, 100, after, BG),
  ))
    if (model.some((message) => message.role === 'toolResult' && FILE_TOOLS.has(message.toolName))) return true;

  return false;
}

/** A conversation holding the entries above `cut`: a fork at the one just above it, or an empty one. */
async function forkAbove({ harness }: MessageHost, conversation: Conversation, cut: EntryId): Promise<Conversation> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only an upper bound for the scan; it need not name an entry.
  const below = (cut - 1) as EntryId;
  const above = await conversation.entries({ maxEntryId: below, order: 'descending' }, 1, undefined, BG);
  const at = above.items[0]?.id;

  if (at !== undefined) return conversation.fork(at, { ownership: { kind: 'ownerless' } }, BG);

  // Nothing above the cut to fork at. A fork carries the whole agent configuration; a new conversation gets the model
  // and effort, the things a session configures (`configureModel`). Copy more here if a session ever sets more.
  const { model, thinkingLevel } = await conversation.agent(BG);

  if (!model) throw new Error('Missing Pi binding');
  const agent = { model: { provider: model.provider, modelId: model.modelId }, thinkingLevel };

  return (await harness.pi()).createConversation({ ownership: { kind: 'ownerless' }, agent }, BG);
}

/** Called under the session's admission lock, with the session as it is now. */
export async function rewind(
  host: MessageHost,
  session: Session,
  conversationId: string,
  request: RewindRequest,
): Promise<Result<RewindReceipt>> {
  const { store, harness } = host;
  const { operationId, before } = request;
  const taken = store.operationKind(operationId);

  if (taken && taken !== 'rewind') return failure('operation_conflict');

  // Before every check below: a retry gets its receipt though the conversation it named is no longer active.
  const saved = store.rewind(operationId);

  if (saved) {
    const same = saved.request.conversationId === conversationId && saved.request.before === before;

    return same ? success(RewindReceipt.parse(saved.receipt)) : failure('operation_conflict');
  }

  if (conversationId !== session.activeConversationId) return failure('conversation_not_active');

  // Idle means nothing is under way: no run or queued message, no compaction, no request being decided or delivered,
  // and nothing Pi itself still counts as running. A request that only waits on the user is not work.
  const idle =
    IDLE_RUNS.has(session.run.kind) &&
    session.pending.length === 0 &&
    session.compaction === null &&
    !requestsWorking(store) &&
    !(await harness.busy(conversationId));

  if (!idle) return failure('session_not_idle');
  const conversation = await harness.requireConversation(conversationId);
  const cut = await visibleEntry(conversation, before);

  if (cut === undefined) return failure('entry_not_found');

  // A crash from here to the transaction leaves a fork nothing points at, and a retry makes another. Nothing lists
  // conversations, so it is unreachable. If something ever does, write the operation ID inside the fork's commit and
  // look it up before forking.
  const fork = await forkAbove(host, conversation, cut);
  const forkId = String(fork.id);

  if (await cutChangedFiles(conversation, cut))
    await writeNotice(harness, forkId, `rewind:${operationId}`, FILES_KEPT_NOTICE);

  const operation = RewindOperation.parse({
    request: { operationId, conversationId, before },
    receipt: {
      operationId,
      sessionId: session.id,
      conversationId: forkId,
      action: 'rewind_conversation',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    },
  });

  store.transaction(() => {
    store.saveRewind(operation);
    store.saveSession({
      ...store.requireSession(),
      runtime: { conversationId: forkId, rewoundAt: operation.receipt.acceptedAt },
    });

    // A request filed when the conversation's newest entry was the cut one or a later one was asked in the part that is
    // gone.
    questions.dropCut(store, Number(before));
    secretRequests.dropCut(store, Number(before));
    forgetMessages(store, Number(before));
  });

  return success(RewindReceipt.parse(operation.receipt));
}
