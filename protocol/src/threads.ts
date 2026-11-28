/**
 * Path: protocol/src/threads.ts
 * Used by: protocol/src/index.ts.
 * Purpose: A session's threads, each one conversation line with its own run, queue, requests, todos and usage: the full `Thread`, the `ThreadSummary` a `Session` lists, and the run and usage shapes they share.
 */

import { z } from 'zod';

import { MessageAttachments } from './attachments.ts';
import { SecretRequest } from './environments.ts';
import { BranchName } from './git.ts';
import { Question, Todo, TODO_LIMITS } from './interaction.ts';
import { ConversationId, OperationId, RunId, SessionId, SubagentName, ThreadId, Timestamp } from './primitives.ts';
import { AgentMessageSource } from './transcript.ts';

export const RunFailureCode = z.enum([
  'rate_limited',
  'overloaded',
  'context_overflow',
  'auth',
  'billing',
  // The provider's policy check blocked the request. The message stays in the conversation, so a retry may be blocked too.
  'refused',
  'internal',
  'unknown',
]);

export type RunFailureCode = z.infer<typeof RunFailureCode>;

export const RunState = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('idle') }),
  z.strictObject({ kind: z.literal('running'), runId: RunId }),
  z.strictObject({ kind: z.literal('cancelling'), runId: RunId }),
  z.strictObject({ kind: z.literal('completed'), runId: RunId }),
  z.strictObject({ kind: z.literal('cancelled'), runId: RunId }),
  // Pi is waiting out a transient provider failure and will try again by itself.
  z.strictObject({
    kind: z.literal('retrying'),
    runId: RunId,
    code: RunFailureCode,
    message: z.string().min(1),
    nextAttemptAt: Timestamp,
  }),
  z.strictObject({ kind: z.literal('failed'), runId: RunId, code: RunFailureCode, message: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('uncertain'),
    runId: RunId,
    operationId: OperationId,
    reason: z.string().min(1),
  }),
]);

export type RunState = z.infer<typeof RunState>;

/** Whether a run is under way: working, waiting to retry, or being cancelled. */
export const runUnderWay = (run: RunState) => ['running', 'retrying', 'cancelling'].includes(run.kind);

const CompactionReason = z.enum(['manual', 'threshold', 'overflow']);

// Pi's compaction task projected for clients: running now, or (below) the newest failure. Messages are fixed text.
const CompactionState = z.strictObject({
  reason: CompactionReason,
  blocking: z.boolean(),
  attempt: z.number().int().positive(),
  nextAttemptAt: Timestamp.optional(),
});

const CompactionFailure = z.strictObject({
  reason: CompactionReason,
  code: RunFailureCode,
  message: z.string().min(1),
});

export const MessageMode = z.enum(['reject', 'steer', 'followUp']);

export const MessageText = z.string().min(1).max(64_000);

// Who wrote a message: the user, the server (a question answer or a secret request's outcome), or another agent.
export const MessageSource = z.enum(['user', 'system', 'agent']);

// Inputs a thread holds waiting for the model; a message past this is refused.
export const PENDING_INPUTS_LIMIT = 100;

// Questions and secret requests a thread lists: the open ones plus the newest decided ones.
export const FOLLOW_UP_LIMIT = 100;

// A title is at most this many characters.
export const SESSION_TITLE_LIMIT = 80;

export const SessionTitle = z.string().trim().min(1).max(SESSION_TITLE_LIMIT);

/** The title a thread gets from its first message: the first line, trimmed and cut to the limit. */
export const sessionTitle = (text: string) =>
  (text.trim().split('\n')[0] ?? '').trim().slice(0, SESSION_TITLE_LIMIT).trimEnd();

// Spend as Pi records it on each model response and tool result, summed over the conversations it covers. Cost is US
// dollars at the model catalog's price: an estimate of the bill, not the bill.
export const SessionUsage = z.strictObject({
  input: z.int().nonnegative(),
  output: z.int().nonnegative(),
  cacheRead: z.int().nonnegative(),
  cacheWrite: z.int().nonnegative(),
  totalTokens: z.int().nonnegative(),
  cost: z.strictObject({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative(),
    cacheWrite: z.number().nonnegative(),
    total: z.number().nonnegative(),
  }),
});

export type SessionUsage = z.infer<typeof SessionUsage>;

export const ThreadModel = z.strictObject({ provider: z.string().min(1).max(128), id: z.string().min(1).max(256) });

// A subagent's own Git worktree. `path` is relative to the sandbox root.
export const ThreadWorktree = z.strictObject({
  repoPath: z.string().min(1),
  path: z.string().min(1),
  branch: BranchName,
});

const threadCore = {
  // The primary thread's ID is the session ID.
  id: ThreadId,
  kind: z.enum(['primary', 'subagent']),
  // Null on the primary.
  name: SubagentName.nullable(),
  // The primary's is null until the first user message, then its first line until a rename. A subagent's is the first
  // line of its task.
  title: SessionTitle.nullable(),
  // Null on the primary.
  parentThreadId: ThreadId.nullable(),
  // The conversation messages go to. The primary's changes when the user goes back (rewind); a client then moves to
  // the new conversation's routes and stream.
  activeConversationId: ConversationId,
  model: ThreadModel,
  // The working directory, relative to the sandbox root; null is the root.
  cwd: z.string().min(1).nullable(),
  worktree: ThreadWorktree.nullable(),
  run: RunState,
  createdAt: Timestamp,
  // Its active conversation's newest committed message, or its last rewind if that is later.
  updatedAt: Timestamp,
};

/** A thread as `Session.threads` lists it. */
export const ThreadSummary = z.strictObject({
  ...threadCore,
  // Questions and secret requests waiting on the user.
  openRequests: z.int().nonnegative(),
});

export type ThreadSummary = z.infer<typeof ThreadSummary>;

// A session holds its primary thread and at most this many subagents.
export const SUBAGENT_LIMIT = 64;

/** One conversation line in full. `run`, `compaction`, `compactionFailure`, `pending` and `todos` describe its active conversation. */
export const Thread = z.strictObject({
  ...threadCore,
  sessionId: SessionId,
  compaction: CompactionState.nullable().default(null),
  compactionFailure: CompactionFailure.nullable().default(null),
  pending: z
    .array(
      z.strictObject({
        operationId: OperationId,
        runId: RunId,
        mode: MessageMode,
        status: z.enum(['queued', 'running', 'parked']),
        // What was sent, so every client can show a message before it enters the transcript.
        text: MessageText,
        attachments: MessageAttachments.default([]),
        source: MessageSource.default('user'),
        // Present only on a message another agent sent.
        from: AgentMessageSource.optional(),
      }),
    )
    .max(PENDING_INPUTS_LIMIT)
    .default([]),
  // Open questions to the user plus the most recent answered ones. Only the primary thread asks.
  questions: z.array(Question).max(FOLLOW_UP_LIMIT).default([]),
  // Open requests for network secrets plus the most recent decided ones. Never a value. Only the primary thread asks.
  secretRequests: z.array(SecretRequest).max(FOLLOW_UP_LIMIT).default([]),
  // The agent's task list, as of the conversation's current point. A subagent shows its parent's.
  todos: z.array(Todo).max(TODO_LIMITS.tasks).default([]),
  // This thread's conversations only.
  usage: SessionUsage,
});

export type Thread = z.infer<typeof Thread>;
