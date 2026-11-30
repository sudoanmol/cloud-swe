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
  type Task,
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
 * Answers of a worker already reported, each as `<sender thread>:<entry>`: several messages of one sender can end in one
 * answer, which that sender hears once, and every sender hears it. `awaiting` holds the messages whose reporter waits to
 * report to `from`, so a passive report of the same answer to the same thread stands back; `passive` the messages that
 * have a passive reporter.
 */
type Awaiting = { from: string; operationId: string };

const Reported = defineDoc<{ answers: string[]; awaiting?: Awaiting[]; passive?: string[] }>({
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
export type ReporterInput =
  | {
      from: string;
      to: string;
      message: string;
      mode: 'steer' | 'followUp';
      kind: 'task' | 'message';
      /** Delivers and waits for no answer: only a refused delivery is reported. */
      quiet?: boolean;
      /** The working slot (holdSlot) the delivery frees once it has been through admission. */
      slot?: string;
    }
  // `wakes`: the outcome reaches `from` as a report, which starts a turn, instead of a notice.
  | { from: string; to: string; passive: { operationId: string; wakes?: boolean } };

type PassiveInput = Extract<ReporterInput, { passive: object }>;

// `attempt` counts the tries of the phase's admission that Pi left unconfirmed.
type ReporterState = { phase: 'deliver'; attempt?: number } | { phase: 'report'; report?: string; attempt?: number };

// Only its sender can derive an agent message's operation ID, so nobody else can retry an unconfirmed admission, and
// the receiver's thread stays unresolved, refusing every message, until it is retried. The task sleeps and tries again
// under the same ID, which is idempotent.
// ponytail: retries without an end, at most 5 minutes apart. Give up and withdraw the message if a stuck one shows up.
const retryAt = (now: number, attempt: number) => now + Math.min(5000 * 2 ** (attempt - 1), 300_000);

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

/** Whether another message to the worker settled with this answer and its reporter will report it to `from`. */
async function awaited(
  tx: Tx,
  conversationId: ConversationId,
  awaiting: readonly Awaiting[],
  from: string,
  answer: EntryId,
) {
  for (const { operationId } of awaiting.filter((waiting) => waiting.from === from)) {
    const other = await tx.submissionByRequest(conversationId, operationId);

    if (other?.status === 'done' && other.answer === answer) return true;
  }

  return false;
}

// Deliveries on their way to a worker, in this process, by the worker's thread: a Reporter started and not yet through
// admission. They count as work, so the calls of one tool round can't start more workers than the cap, and a worktree
// isn't removed under a worker about to start.
// ponytail: in memory, so a restart between a send and its admission forgets the slot and the cap can be passed by
// that many. Keep them in storage if that ever matters.
const slots = new WeakMap<DurableObjectStorage, Map<string, Set<string>>>();

/** Holds a working slot for a delivery to `threadId` until its Reporter has been through admission. */
export function holdSlot(storage: DurableObjectStorage, threadId: string): string {
  const slot = crypto.randomUUID();
  const held = slots.get(storage) ?? new Map<string, Set<string>>();
  slots.set(storage, held.set(threadId, (held.get(threadId) ?? new Set<string>()).add(slot)));

  return slot;
}

const freeSlot = (storage: DurableObjectStorage, threadId: string, slot: string | undefined) =>
  slot !== undefined && slots.get(storage)?.get(threadId)?.delete(slot);

/** Whether a delivery is on its way to the thread. */
export const slotHeld = (storage: DurableObjectStorage, threadId: string) =>
  (slots.get(storage)?.get(threadId)?.size ?? 0) > 0;

const locks = new WeakMap<DurableObjectStorage, Promise<unknown>>();

/** Runs a check of the working cap and what it lets start one at a time per session, so parallel tool calls can't pass it together. */
export function oneAtATime<T>(storage: DurableObjectStorage, work: () => Promise<T>): Promise<T> {
  const run = (locks.get(storage) ?? Promise.resolve()).then(work);
  locks.set(
    storage,
    run.catch(() => undefined),
  );

  return run;
}

/**
 * Delivers one message and reports the answer to the sender, durably: each phase ends with a checkpoint, and after a
 * restart the task resumes from the last one. Both admissions have IDs derived from the task, so the receiver gets the
 * message once and the sender the report once. A refused delivery is reported as a failure, never retried; one Pi left
 * unconfirmed is retried until it is settled either way.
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

    if ('slot' in input && (!sender || !target)) freeSlot(host.storage, input.to, input.slot);

    if (!sender || !target) return undefined;
    const operationId = 'passive' in input ? input.passive.operationId : await deterministicUuid(`subagent:${taskId}`);
    const saved = await readMessage(host.storage, operationId);

    if ('passive' in input) {
      const settled = saved && (await host.settled(saved.receipt.conversationId, operationId, context));

      return settled && { conversationId: saved.receipt.conversationId, operationId, settled, target };
    }

    // A retry goes where the first attempt was admitted, even if the receiver's conversation moved since.
    const conversationId = saved?.receipt.conversationId ?? target.conversationId;
    const from = AgentMessageSource.parse({ threadId: sender.id, name: sender.name, kind: input.kind });
    const request = SubmitMessageRequest.parse({ operationId, mode: input.mode, text: input.message });

    // Said before the message is admitted: a fast answer must find this reporter waiting, or a passive one would report it.
    if (!input.quiet)
      await runtime.commit(async (tx) => {
        const reported = await tx.doc(Reported, piConversation(conversationId));

        if (!reported.awaiting?.some((waiting) => waiting.operationId === operationId))
          reported.awaiting = [...(reported.awaiting ?? []), { from: input.from, operationId }];

        return undefined;
      }, context);

    // Not through admission while Pi leaves it unconfirmed: it keeps its slot for the retry.
    let waits = false;

    const admitted = await host
      .admit(conversationId, request, from)
      .then((result) => {
        waits = !result.ok && result.code === 'message_unconfirmed';

        return result;
      })
      .finally(() => {
        if (!waits) freeSlot(host.storage, input.to, input.slot);
      });

    if (waits) return 'unconfirmed';

    if (admitted.ok && input.quiet) return undefined;

    const settled = await host.settled(conversationId, operationId, context);

    if (!settled) {
      const why = admitted.ok ? 'it was not admitted' : renderMessage(admitted.code, admitted.params);

      return { conversationId, operationId, failure: `[${label(target)} did not get the ${input.kind}: ${why}]` };
    }

    return { conversationId, operationId, settled, target };
  };

  const Reporter: Task<ReporterInput, ReporterState, null, object> = defineTask<ReporterInput, ReporterState, null>({
    name: 'cloud-swe.subagent-reporter',
    version: 1,
    initial: () => ({ phase: 'deliver' }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const { input } = reporter;
        const delivered = await deliver(input, reporter.id, runtime, context);

        if (delivered === 'unconfirmed') {
          const attempt = (reporter.state.checkpoint.attempt ?? 0) + 1;

          return runtime.sleepUntil(retryAt(runtime.now(), attempt), { phase: 'deliver', attempt }, context);
        }

        // One commit records the answer as reported and decides the report, so a restart doesn't decide again.
        await runtime.commit(async (tx) => {
          const next = (report?: string) => ({ status: 'running', checkpoint: { phase: 'report', report } }) as const;

          if (!delivered) return next();
          const { conversationId, operationId } = delivered;
          const reported = await tx.doc(Reported, piConversation(conversationId));
          const awaiting = (reported.awaiting ?? []).filter((waiting) => waiting.operationId !== operationId);

          if (reported.awaiting) reported.awaiting = awaiting;

          if ('failure' in delivered) return next(delivered.failure);
          const { settled, target } = delivered;

          const told =
            'passive' in input && !input.passive.wakes ? `[the user messaged ${label(target)} directly]\n` : '';

          // `aborted`: stopped, or withdrawn while queued. Nothing to report.
          if (settled.status === 'unanswered')
            return next(
              settled.reason === 'aborted' ? undefined : `${told}[${label(target)} failed: ${settled.reason}]`,
            );

          if (settled.type !== 'input') return next();
          const heard = `${input.from}:${settled.answer}`;

          if (reported.answers.includes(heard)) return next();

          // The same thread's reporter waiting on the same answer reports it, as a message that starts a turn.
          if (
            'passive' in input &&
            (await awaited(tx, piConversation(conversationId), awaiting, input.from, settled.answer))
          )
            return next();
          reported.answers.push(heard);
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
        const { input } = reporter;
        const session = await requireSession(host.storage);
        const sender = threadById(session, input.from);
        const target = threadById(session, input.to);
        const key = `subagent-report:${reporter.id}`;
        let resumed: { input: PassiveInput; conversationId: string } | undefined;

        if (report !== undefined && sender && target && 'passive' in input && !input.passive.wakes)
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

          if (!admitted.ok && admitted.code === 'message_unconfirmed') {
            const attempt = (reporter.state.checkpoint.attempt ?? 0) + 1;

            return runtime.sleepUntil(retryAt(runtime.now(), attempt), { phase: 'report', report, attempt }, context);
          }

          if (!admitted.ok) await host.notice(conversationId, key, report);
          // A report to a worker starts a turn that goes on with its task, and no reporter waits for that turn's
          // answer: its parent hears it through one started here.
          else if (sender.kind === 'subagent' && sender.parentThreadId !== null)
            resumed = {
              input: { from: sender.parentThreadId, to: sender.id, passive: { operationId, wakes: true } },
              conversationId,
            };
        }

        await runtime.commit(async (tx) => {
          if (resumed) await startPassive(tx, Reporter, resumed.input, resumed.conversationId);

          return { status: 'terminal', outcome: { status: 'completed', result: null } };
        }, context);
      },
    },
    abort: ({ input }, runtime, context) => {
      if ('slot' in input) freeSlot(host.storage, input.to, input.slot);

      return runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
    },
  });

  return Reporter;
}

/** Starts a passive reporter for a message already admitted to `conversationId`, once per message. */
async function startPassive(
  tx: Tx,
  Reporter: Task<ReporterInput, ReporterState, null, object>,
  input: PassiveInput,
  conversationId: string,
) {
  const reported = await tx.doc(Reported, piConversation(conversationId));
  const { operationId } = input.passive;

  if (reported.passive?.includes(operationId)) return;
  reported.passive = [...(reported.passive ?? []), operationId];
  await tx.createTask(Reporter, input, {
    ownership: { kind: 'conversation' },
    conversationId: piConversation(conversationId),
    background: true,
  });
}

/**
 * Starts the passive reporter of a user's message to a worker: the parent learns the outcome as a notice on its next
 * turn. `pi` commits outside any tool, so the task belongs to the worker's conversation.
 */
export async function reportUserMessage(
  pi: Pick<Harness, 'commit'>,
  Reporter: ReturnType<typeof reporterTask>,
  input: PassiveInput,
  conversationId: string,
  context: Context,
) {
  await pi.commit((tx) => startPassive(tx, Reporter, input, conversationId), context);
}
