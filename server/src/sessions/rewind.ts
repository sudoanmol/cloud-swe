import { RewindReceipt, type RewindRequest, type Session } from '@cloud-swe/protocol';

import { dismissCommands } from '../commands/wakes.ts';
import { secretRequests } from '../environments/secret-requests.ts';
import { isResult } from '../harness/entries.ts';
import { requestsWorking } from '../harness/follow-ups.ts';
import { RewindOperation } from '../harness/session-store.ts';
import { taskEnded } from '../harness/threads.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { questions } from '../tools/questions.ts';
import { stopSubagents } from './cancellation.ts';
import { pendingMessages, runState } from './run-state.ts';
import type { SessionHost } from './session-host.ts';

// Tools that can change files or Git in the sandbox. A script can call the others, and a subagent has them too, which a
// message can start again.
const FILE_TOOLS = new Set([
  'bash',
  'bash_background',
  'write',
  'edit',
  'git_clone',
  'execute',
  'delegate_task',
  'thread_send',
]);

const FILES_KEPT_NOTICE =
  'The user went back to this point in the conversation. Files and Git in the sandbox were not reverted and may ' +
  'contain changes made after it. Check the current state before relying on memory.';

const IDLE_RUNS: ReadonlySet<Session['run']['kind']> = new Set(['idle', 'waiting', 'completed', 'cancelled', 'failed']);

/** Whether nothing is under way. A request that only waits on the person is not work. */
const isIdle = (host: SessionHost, conversation: number) =>
  IDLE_RUNS.has(runState(host, conversation).kind) &&
  pendingMessages(host, conversation).length === 0 &&
  !host.inputs.compaction(conversation) &&
  !requestsWorking(host.store);

/** Moves the session to a new conversation that holds what the old one has above an entry, as one write. */
export function rewind(host: SessionHost, conversation: number, request: RewindRequest): Result<RewindReceipt> {
  const { store, transcript, inputs } = host;
  const { operationId, before } = request;

  return store.transaction((): Result<RewindReceipt> => {
    // Before every check below: a retry gets its receipt though the conversation it named is no longer active.
    const saved = store.rewind(operationId);

    if (saved) {
      const isSame = saved.request.conversationId === String(conversation) && saved.request.before === before;

      return isSame ? success(RewindReceipt.parse(saved.receipt)) : failure('operation_conflict');
    }

    if (store.operationKind(operationId) || inputs.find(operationId)) return failure('operation_conflict');
    const session = store.requireSession();

    if (session.conversationId !== conversation) return failure('conversation_not_active');
    if (!isIdle(host, conversation)) return failure('session_not_idle');
    const cut = Number(before);

    const first = Number.isSafeInteger(cut) ? transcript.entry(conversation, cut) : undefined;

    if (!first) return failure('entry_not_found');
    const [above] = transcript.entries(conversation, { before: cut, limit: 1, newestFirst: true });
    const { model } = transcript.requireConversation(conversation);
    const next = transcript.createConversation(model, above && { conversation, upto: above.id });

    const changedFiles = transcript
      .entries(conversation, { after: cut - 1 })
      .some((entry) => isResult(entry) && FILE_TOOLS.has(entry.result.toolName));

    if (changedFiles)
      transcript.append(next, { kind: 'notice', notice: { text: FILES_KEPT_NOTICE, source: 'rewind' } });

    const operation = RewindOperation.parse({
      request: { operationId, conversationId: String(conversation), before },
      receipt: {
        operationId,
        sessionId: store.id,
        conversationId: String(next),
        action: 'rewind_conversation',
        status: 'accepted',
        acceptedAt: new Date().toISOString(),
      },
    });

    store.saveRewind(conversation, operation);
    store.saveSession({ ...session, conversationId: next, rewoundAt: operation.receipt.acceptedAt });
    // What was asked in the part that is gone is gone with it, and so is what was said there from search.
    questions.dropCut(store, cut);
    secretRequests.dropCut(store, cut);
    transcript.forget(cut);
    // The agent no longer knows of the tasks it gave subagents there, nor of the commands it was to be woken for.
    stopSubagents(host, first.createdAt);
    dismissCommands(host, { since: first.createdAt, stops: false });
    const parent = taskEnded(host, { state: 'cancelled' });
    if (parent) host.threads.arrived(parent);

    return success(RewindReceipt.parse(operation.receipt));
  });
}
