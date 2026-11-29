/**
 * Path: server/src/tools/subagent-tasks.ts
 * Used by: server/src/sessions/subagent-host.ts, server/src/tools/{registry,subagents}.ts.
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
  type SettledSubmissionRecord,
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
};

// A report longer than this is cut, and names where the rest is.
const REPORT_BYTES = 16 * 1024;

// SAFETY: a stored conversation ID is Pi's own decimal spelling of one (sessions/pi.ts).
const piConversation = (id: string) => Number(id) as ConversationId;

/** Answers of a worker already reported: several messages can end in one answer, which is reported once. */
const Reported = defineDoc<{ answers: EntryId[] }>({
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

/** One message from thread `from` to thread `to`, and what it is to the receiver. */
export type ReporterInput = {
  from: string;
  to: string;
  message: string;
  mode: 'steer' | 'followUp';
  kind: 'task' | 'message';
};

type ReporterState = { phase: 'deliver' } | { phase: 'report'; report?: string };

const label = (thread: { name: string | null }) =>
  thread.name === null ? 'the orchestrator' : `subagent ${thread.name}`;

const textOf = (message: AssistantMessage | undefined) =>
  (message?.content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

/** The answer as reported, cut at REPORT_BYTES on a character boundary. */
export function reportText(name: string, answer: string, worktree: string | null): string {
  const head = `[subagent ${name} answered]\n`;
  const bytes = new TextEncoder().encode(answer);

  if (bytes.length <= REPORT_BYTES) return head + answer;
  const cut = new TextDecoder().decode(bytes.subarray(0, REPORT_BYTES)).replace(/�$/, '');
  const where = worktree === null ? '' : ` Its worktree is ${worktree}.`;

  return `${head}${cut}\n[The answer was cut at 16 KB; ask ${name} for the rest.${where}]`;
}

/**
 * Delivers one message and reports the answer to the sender, durably: each phase ends with a checkpoint, and after a
 * restart the task resumes from the last one. Both admissions have IDs derived from the task, so the receiver gets the
 * message once and the sender the report once. A refused delivery is reported as a failure, never retried.
 */
export function reporterTask(host: SubagentHost) {
  const deliver = async (input: ReporterInput, taskId: number, context: Context) => {
    const session = await requireSession(host.storage);
    const sender = threadById(session, input.from);
    const target = threadById(session, input.to);

    if (!sender || !target) return undefined;
    const operationId = await deterministicUuid(`subagent:${taskId}`);

    // A retry goes where the first attempt was admitted, even if the receiver's conversation moved since.
    const conversationId =
      (await readMessage(host.storage, operationId))?.receipt.conversationId ?? target.conversationId;

    const from = AgentMessageSource.parse({ threadId: sender.id, name: sender.name, kind: input.kind });
    const request = SubmitMessageRequest.parse({ operationId, mode: input.mode, text: input.message });
    const admitted = await host.admit(conversationId, request, from);
    const settled = await host.settled(conversationId, operationId, context);

    if (!settled) {
      const why = admitted.ok ? 'it was not admitted' : renderMessage(admitted.code, admitted.params);

      return { conversationId, settled, failure: `[${label(target)} did not get the ${input.kind}: ${why}]` };
    }

    return { conversationId, settled, target };
  };

  return defineTask<ReporterInput, ReporterState, null>({
    name: 'cloud-swe.subagent-reporter',
    version: 1,
    initial: () => ({ phase: 'deliver' }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const delivered = await deliver(reporter.input, reporter.id, context);

        // One commit records the answer as reported and decides the report, so a restart doesn't decide again.
        await runtime.commit(async (tx) => {
          const next = (report?: string) => ({ status: 'running', checkpoint: { phase: 'report', report } }) as const;

          if (!delivered) return next();

          if ('failure' in delivered) return next(delivered.failure);
          const { settled, target, conversationId } = delivered;

          // `aborted`: stopped, or withdrawn while queued. Nothing to report.
          if (settled.status === 'unanswered')
            return next(settled.reason === 'aborted' ? undefined : `[${label(target)} failed: ${settled.reason}]`);

          if (settled.type !== 'input') return next();
          const reported = await tx.doc(Reported, piConversation(conversationId));

          if (reported.answers.includes(settled.answer)) return next();
          reported.answers.push(settled.answer);
          const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
          const text = textOf(answer?.role === 'assistant' ? answer : undefined);

          return next(reportText(target.name ?? 'orchestrator', text, target.worktree?.path ?? null));
        }, context);
      },
      // A follow-up input for the sender's active conversation, resolved now: it starts a turn when the sender is idle
      // and waits for its current answer otherwise. A refused report stays in the sender's context as a notice.
      report: async (reporter, runtime, context) => {
        const { report } = reporter.state.checkpoint;
        const session = await requireSession(host.storage);
        const sender = threadById(session, reporter.input.from);
        const target = threadById(session, reporter.input.to);

        if (report !== undefined && sender && target) {
          const operationId = await deterministicUuid(`subagent-report:${reporter.id}`);

          const conversationId =
            (await readMessage(host.storage, operationId))?.receipt.conversationId ?? sender.conversationId;

          const from = AgentMessageSource.parse({ threadId: target.id, name: target.name, kind: 'report' });

          const admitted = await host.admit(
            conversationId,
            SubmitMessageRequest.parse({ operationId, mode: 'followUp', text: report }),
            from,
          );

          if (!admitted.ok && admitted.code !== 'message_unconfirmed')
            await host.notice(conversationId, `subagent-report:${reporter.id}`, report);
        }

        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context);
      },
    },
    abort: (_reporter, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
}
