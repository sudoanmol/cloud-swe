/**
 * Path: server/src/tools/subagent-tasks.ts
 * Used by: server/src/sessions/{subagent-host,thread}.ts, server/src/tools/{message-agent,registry,subagents}.ts.
 * Purpose: The durable Pi tasks behind subagents: the anchor that owns a worker's conversation, and the reporter that delivers one message to a thread and reports its answer back to the sender.
 */

import { AgentMessageSource, type OperationReceipt, SubmitMessageRequest, type Thread } from '@cloud-swe/protocol';
import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  type ConversationId,
  defineDoc,
  defineTask,
  type EntryId,
  type Harness,
  type SettledSubmissionRecord,
  type TaskRuntime,
  type Tx,
} from '@earendil-works/pi-durable';

import { renderMessage, type Result } from '../errors.ts';
import { deterministicUuid } from '../ids.ts';
import { readMessage, requireSession, threadById } from '../thread-store.ts';

/** What the subagent tool and its tasks reach in the session, which lives in `sessions/` and is passed in. */
export type SubagentHost = {
  storage: DurableObjectStorage;
  /** Admits a message another agent sent, through the session's one admission path. */
  admit: (
    conversationId: string,
    request: SubmitMessageRequest,
    from: AgentMessageSource,
  ) => Promise<Result<OperationReceipt>>;
  /** Waits for Pi to settle an admitted message; undefined when Pi has none by that operation ID. */
  settled: (
    conversationId: string,
    operationId: string,
    context: Context,
  ) => Promise<SettledSubmissionRecord | undefined>;
  /** Model-only context for a conversation, written once per key, that starts no run. */
  notice: (conversationId: string, key: string, text: string) => Promise<void>;
  /** One thread as clients see it. */
  thread: (threadId: string) => Promise<Thread | undefined>;
  /**
   * The normal cancellation of a thread's current run, which also interrupts its remote commands, under `operationId`:
   * `idle` when it has no run to stop.
   */
  cancel: (threadId: string, operationId: string) => Promise<'stopped' | 'idle' | 'unconfirmed'>;
  /** What a thread is running now: each unfinished tool call, with its command for a shell call. */
  activity: (threadId: string) => Promise<string[]>;
  /** Wakes every client stream, for a change Pi doesn't publish to the conversation a client watches. */
  changed: () => void;
};

// A report longer than this is cut, and names where the rest is.
const REPORT_BYTES = 16 * 1024;

// SAFETY: a stored conversation ID is Pi's own decimal spelling of one (sessions/pi.ts).
const piConversation = (id: string) => Number(id) as ConversationId;

/**
 * Answers of a worker already reported: several messages can end in one answer, which is reported once. `awaiting`
 * holds the messages whose reporter waits to report to a parent, so a passive report of the same answer stands back;
 * `passive` the user messages that have a passive reporter.
 */
const Reported = defineDoc<{ answers: EntryId[]; awaiting?: string[]; passive?: string[] }>({
  kind: 'cloud-swe.subagent-reported',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: () => false,
  initial: () => ({ answers: [] }),
});

/**
 * Owns a worker's conversation and finishes at once. A background task is a boundary: the parent's cancel and idle
 * waits stop there, so the worker outlives the parent's turns.
 */
export const Anchor = defineTask<null, { phase: 'done' }, null>({
  name: 'cloud-swe.subagent-anchor',
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: (_anchor, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context),
  },
  abort: (_anchor, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

/**
 * One message from thread `from` to thread `to`, and what it is to the receiver. A `passive` reporter delivers nothing:
 * it waits for the user's message `operationId`, already admitted to `to`, and tells `from` the outcome as a notice.
 */
export type ReporterInput = {
  from: string;
  to: string;
  message: string;
  mode: 'steer' | 'followUp';
  kind: 'task' | 'message';
  passive?: { operationId: string };
};

type ReporterState = { phase: 'deliver' } | { phase: 'report'; report?: string };

const label = (thread: { name: string | null }) =>
  thread.name === null ? 'the orchestrator' : `subagent ${thread.name}`;

const textOf = (message: AssistantMessage | undefined) =>
  (message?.content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

/** The answer as reported, cut at REPORT_BYTES on a character boundary. `name` is null for the orchestrator. */
export function reportText(name: string | null, answer: string, worktree: string | null): string {
  const head = `[${label({ name })} answered]\n`;
  const bytes = new TextEncoder().encode(answer);

  if (bytes.length <= REPORT_BYTES) return head + answer;
  const cut = new TextDecoder().decode(bytes.subarray(0, REPORT_BYTES)).replace(/�$/, '');
  const where = worktree === null ? '' : ` Its worktree is ${worktree}.`;

  return `${head}${cut}\n[The answer was cut at 16 KB; ask ${name ?? 'the orchestrator'} for the rest.${where}]`;
}

/** Whether another message to the worker settled with this answer and its reporter will report it. */
async function awaited(tx: Tx, conversationId: ConversationId, awaiting: readonly string[], answer: EntryId) {
  for (const operationId of awaiting) {
    const other = await tx.submissionByRequest(conversationId, operationId);

    if (other?.status === 'done' && other.answer === answer) return true;
  }

  return false;
}

/**
 * Delivers one message and reports the answer to the sender, durably: each phase ends with a checkpoint, and after a
 * restart the task resumes from the last one. Both admissions have IDs derived from the task, so the receiver gets the
 * message once and the sender the report once. A refused delivery is reported as a failure, never retried.
 */
export function reporterTask(host: SubagentHost) {
  // A passive reporter's message is the user's, admitted already; an active one admits its own and says it waits.
  const deliver = async (
    input: ReporterInput,
    taskId: number,
    runtime: TaskRuntime<ReporterInput, ReporterState, null, object>,
    context: Context,
  ) => {
    const session = await requireSession(host.storage);
    const sender = threadById(session, input.from);
    const target = threadById(session, input.to);

    if (!sender || !target) return undefined;
    const operationId = input.passive?.operationId ?? (await deterministicUuid(`subagent:${taskId}`));
    const saved = await readMessage(host.storage, operationId);

    if (input.passive) {
      const settled = saved && (await host.settled(saved.receipt.conversationId, operationId, context));

      return settled && { conversationId: saved.receipt.conversationId, operationId, settled, target };
    }

    // A retry goes where the first attempt was admitted, even if the receiver's conversation moved since.
    const conversationId = saved?.receipt.conversationId ?? target.conversationId;
    const from = AgentMessageSource.parse({ threadId: sender.id, name: sender.name, kind: input.kind });
    const request = SubmitMessageRequest.parse({ operationId, mode: input.mode, text: input.message });
    const admitted = await host.admit(conversationId, request, from);

    await runtime.commit(async (tx) => {
      const reported = await tx.doc(Reported, piConversation(conversationId));

      if (!reported.awaiting?.includes(operationId)) reported.awaiting = [...(reported.awaiting ?? []), operationId];

      return undefined;
    }, context);

    const settled = await host.settled(conversationId, operationId, context);

    if (!settled) {
      const why = admitted.ok ? 'it was not admitted' : renderMessage(admitted.code, admitted.params);

      return { conversationId, operationId, failure: `[${label(target)} did not get the ${input.kind}: ${why}]` };
    }

    return { conversationId, operationId, settled, target };
  };

  return defineTask<ReporterInput, ReporterState, null>({
    name: 'cloud-swe.subagent-reporter',
    version: 1,
    initial: () => ({ phase: 'deliver' }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const { input } = reporter;
        const delivered = await deliver(input, reporter.id, runtime, context);

        // One commit records the answer as reported and decides the report, so a restart doesn't decide again.
        await runtime.commit(async (tx) => {
          const next = (report?: string) => ({ status: 'running', checkpoint: { phase: 'report', report } }) as const;

          if (!delivered) return next();
          const { conversationId, operationId } = delivered;
          const reported = await tx.doc(Reported, piConversation(conversationId));
          const awaiting = (reported.awaiting ?? []).filter((id) => id !== operationId);

          if (reported.awaiting) reported.awaiting = awaiting;

          if ('failure' in delivered) return next(delivered.failure);
          const { settled, target } = delivered;
          const told = input.passive ? `[the user messaged ${label(target)} directly]\n` : '';

          // `aborted`: stopped, or withdrawn while queued. Nothing to report.
          if (settled.status === 'unanswered')
            return next(
              settled.reason === 'aborted' ? undefined : `${told}[${label(target)} failed: ${settled.reason}]`,
            );

          if (settled.type !== 'input' || reported.answers.includes(settled.answer)) return next();

          // A parent's reporter waiting on the same answer reports it, as a message that starts a turn.
          if (input.passive && (await awaited(tx, piConversation(conversationId), awaiting, settled.answer)))
            return next();
          reported.answers.push(settled.answer);
          const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
          const text = textOf(answer?.role === 'assistant' ? answer : undefined);

          return next(told + reportText(target.name, text, target.worktree?.path ?? null));
        }, context);
      },
      // A follow-up input for the sender's active conversation, resolved now: it starts a turn when the sender is idle
      // and waits for its current answer otherwise. A refused report, and a passive one, stay in the sender's context as
      // a notice, which starts no turn.
      report: async (reporter, runtime, context) => {
        const { report } = reporter.state.checkpoint;
        const session = await requireSession(host.storage);
        const sender = threadById(session, reporter.input.from);
        const target = threadById(session, reporter.input.to);
        const key = `subagent-report:${reporter.id}`;

        if (report !== undefined && sender && target && reporter.input.passive)
          await host.notice(sender.conversationId, key, report);
        else if (report !== undefined && sender && target) {
          const operationId = await deterministicUuid(key);

          const conversationId =
            (await readMessage(host.storage, operationId))?.receipt.conversationId ?? sender.conversationId;

          const from = AgentMessageSource.parse({ threadId: target.id, name: target.name, kind: 'report' });

          const admitted = await host.admit(
            conversationId,
            SubmitMessageRequest.parse({ operationId, mode: 'followUp', text: report }),
            from,
          );

          if (!admitted.ok && admitted.code !== 'message_unconfirmed') await host.notice(conversationId, key, report);
        }

        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context);
      },
    },
    abort: (_reporter, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
}

/**
 * Starts the passive reporter of a user's message to a worker, once per message: the parent learns the outcome as a
 * notice on its next turn. `pi` commits outside any tool, so the task belongs to the worker's conversation.
 */
export async function reportUserMessage(
  pi: Pick<Harness, 'commit'>,
  Reporter: ReturnType<typeof reporterTask>,
  input: ReporterInput & { passive: { operationId: string } },
  conversationId: string,
  context: Context,
) {
  await pi.commit(async (tx) => {
    const reported = await tx.doc(Reported, piConversation(conversationId));
    const { operationId } = input.passive;

    if (reported.passive?.includes(operationId)) return;
    reported.passive = [...(reported.passive ?? []), operationId];
    await tx.createTask(Reporter, input, {
      ownership: { kind: 'conversation' },
      conversationId: piConversation(conversationId),
      background: true,
    });
  }, context);
}
