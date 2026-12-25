// Older apps read these responses, so fields and variants are only added: "Tolerance and samples" in README.md.

import { z } from 'zod';

import { MessageAttachments } from './attachments.ts';
import { BackgroundCommand } from './background.ts';
import { EnvironmentName, SecretRequest } from './environments.ts';
import { InitialRepo, Repo } from './git.ts';
import { Question, Todo, TODO_LIMITS } from './interaction.ts';
import { ModelChoice, ThinkingEffort } from './models.ts';
import {
  ConversationId,
  Cursor,
  EntryId,
  OperationId,
  RunId,
  SessionId,
  Timestamp,
  WorkspaceId,
} from './primitives.ts';
import { MessageFrom } from './senders.ts';
import { CompactionReason, Entry, HISTORY_PAGE_LIMIT, HistoryResponse, LiveState } from './transcript.ts';

export * from './models.ts';

export * from './primitives.ts';

export * from './senders.ts';

export * from './transcript.ts';

// A sandbox template from the server's allowlist (an E2B template name); never a sandbox ID or credential.
export const TemplateName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .brand<'TemplateName'>();

export const ApiErrorCode = z.enum([
  'unauthorized',
  'request_too_large',
  'invalid_request',
  'invalid_cursor',
  'unknown_template',
  'unknown_environment',
  'environment_not_found',
  // ENVIRONMENT_LIMITS: too many environments, variables or network secrets.
  'environment_limit',
  'secret_name_conflict', // One name can't be both a variable and a network secret in an environment.
  'network_secret_unfit',
  'network_secret_missing',
  'network_host_limit',
  'network_header_conflict',
  'mcp_server_not_found',
  'mcp_server_limit',
  // The agent's environment tool on a session created without an environment.
  'no_environment',
  'unknown_model',
  'unsupported_provider',
  'not_found',
  'session_not_found',
  'operation_not_found',
  'question_not_found',
  'secret_request_not_found',
  'conversation_not_found',
  // A message, cancel or compaction sent to a conversation the session has moved off.
  'conversation_not_active',
  // A rewind's `before` names an entry that isn't in the conversation.
  'entry_not_found',
  'attachment_not_found',
  'background_command_not_found',
  // A files read named nothing the sandbox has, or a folder where a file belongs, or the reverse.
  'path_not_found',
  // A changes read named a repository the session hasn't registered, or left it out in a session without a base one.
  'repo_not_found',
  // A changes read named a branch, tag or commit the repository doesn't have, or had no base to compare with.
  'ref_not_found',
  // Over ATTACHMENT_LIMITS.modelBytes, or originalBytes for an original.
  'attachment_too_large',
  // A model copy wider or taller than ATTACHMENT_LIMITS.modelEdge.
  'attachment_dimensions_too_large',
  // Not one of ImageMediaType, or a model copy whose bytes aren't an image of its type.
  'attachment_type_unsupported',
  // The app's sign-in code is unknown, used, expired, or its verifier doesn't match. One code, so none is told apart.
  'invalid_sign_in_code',
  // The login route was given a redirect other than APP_REDIRECT_URI.
  'invalid_redirect',
  // GET /v1/account before sign-in has stored the account's GitHub profile.
  'github_identity_missing',
  // GET /v1/repositories: GitHub failed or refused, so the list can't be read.
  'github_unavailable',
  'operation_conflict',
  'run_not_active',
  'session_busy',
  'compaction_running',
  // A manual compaction of a conversation whose context is under twice what a summary keeps: it would cut too little.
  'nothing_to_compact',
  'session_settling',
  // A rewind while the active conversation has a run, a queued message, a cancellation in flight or a compaction.
  'session_not_idle',
  'input_queue_full',
  // MAX_SANDBOXES sandboxes are already running; a new session or a resume has to wait.
  'sandbox_limit_reached',
  // The sandbox could not start now, also not for as long as the server waits. Nothing was started. Our own sandbox server
  // has no memory left for it, Boat can start none, allows no more starts for now, or has as many as it allows at once.
  'sandbox_no_memory',
  'sandbox_no_machine',
  'sandbox_no_starts',
  'sandbox_too_many',
  'sandbox_not_ready',
  // A files or changes read of a sandbox deleted after a long sleep. A read never replaces it; a message does.
  'sandbox_deleted',
  'sandbox_unreachable',
  'sandbox_not_configured',
  'sandbox_creation_unconfirmed',
  // The sandbox service definitively refused to create a sandbox; nothing was created.
  'sandbox_refused',
  'model_unavailable',
  'cancel_unconfirmed',
  'internal_error',
]);

export const ApiError = z.strictObject({
  error: z.strictObject({
    code: ApiErrorCode,
    message: z.string().min(1),
  }),
});

/** What a chat waits for, since when, and when the server asks for a sandbox again, when it knows that. */
const WorkspaceWait = z.strictObject({
  // `memory` on our own sandbox server, a `machine` at Boat, `starts`, of which Boat allows some an hour and a day, or its
  // `limit` on what goes on at once. `answer`: the sandboxes' provider gives none. `sandbox`: this one got starts and
  // didn't come up, so it is left alone for a while.
  for: z.enum(['memory', 'machine', 'starts', 'limit', 'answer', 'sandbox']),
  since: Timestamp,
  nextTryAt: Timestamp.optional(),
});

export type WorkspaceWait = z.infer<typeof WorkspaceWait>;

export const Workspace = z.strictObject({
  id: WorkspaceId,
  // `waiting`: it can't start yet, and a run waits in line for it. `deleted`: the sandbox is gone and can never run again.
  state: z.enum(['starting', 'waiting', 'running', 'stopped', 'unreachable', 'deleted']),
  // Only while it is `waiting`.
  wait: WorkspaceWait.optional(),
});

export const RunFailureCode = z.enum([
  'rate_limited',
  'overloaded',
  'context_overflow',
  'auth',
  'billing',
  // The provider's policy check blocked the request. The message stays in the conversation, so a retry may be blocked too.
  'refused',
  // The model sent an empty answer or one that was cut off, also when it was asked to go on.
  'unfinished',
  'internal',
  'unknown',
]);

export type RunFailureCode = z.infer<typeof RunFailureCode>;

// What starts a chat's next run by itself.
const WaitsFor = z.enum(['subagents', 'command']);

export const RunState = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('idle') }),
  z.strictObject({ kind: z.literal('running'), runId: RunId }),
  z.strictObject({ kind: z.literal('cancelling'), runId: RunId }),
  z.strictObject({ kind: z.literal('completed'), runId: RunId }),
  z.strictObject({ kind: z.literal('cancelled'), runId: RunId }),
  // The last run has ended, and another starts by itself when what it left behind is done. The chat takes a message
  // meanwhile, and cancelling this run stops what it waits for.
  z.strictObject({ kind: z.literal('waiting'), runId: RunId, for: WaitsFor }),
  // Waiting out a transient provider failure; the next attempt starts by itself.
  z.strictObject({
    kind: z.literal('retrying'),
    runId: RunId,
    code: RunFailureCode,
    message: z.string().min(1),
    nextAttemptAt: Timestamp,
  }),
  // With `for`, what the run left behind starts another one, as when the chat is `waiting`: cancelling this run stops it.
  z.strictObject({
    kind: z.literal('failed'),
    runId: RunId,
    code: RunFailureCode,
    message: z.string().min(1),
    for: WaitsFor.optional(),
  }),
  z.strictObject({
    kind: z.literal('uncertain'),
    runId: RunId,
    operationId: OperationId,
    reason: z.string().min(1),
  }),
]);

// A compaction as clients see it: running now, or (below) the newest failure. Messages are fixed text.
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
const MessageText = z.string().min(1).max(64_000);

// Inputs a session holds waiting for the model; a message past this is refused.
export const PENDING_INPUTS_LIMIT = 100;

// Questions and secret requests a session lists: the open ones plus the newest decided ones.
export const FOLLOW_UP_LIMIT = 100;

// At most this many UTF-16 units, and no half of a surrogate pair, which a client's JSON decoder refuses.
export const SESSION_TITLE_LIMIT = 80;
const LONE_SURROGATE = /\p{Surrogate}/gu;
const wellFormed = (title: string) => title.search(LONE_SURROGATE) < 0;
export const SessionTitle = z.string().trim().min(1).max(SESSION_TITLE_LIMIT).refine(wellFormed);

/** A session's provisional title, from its first user message: the first line, trimmed and cut to the limit. */
export const sessionTitle = (text: string) =>
  (text.trim().split('\n')[0] ?? '').trim().slice(0, SESSION_TITLE_LIMIT).replace(LONE_SURROGATE, '').trimEnd();

// Spend on model responses, compactions included, summed over every conversation in the session. Cost
// is US dollars at the model catalog's price: an estimate of the bill, not the bill.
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

// `run`, `compaction`, `compactionFailure`, `pending` and `todos` describe the active conversation.
export const Session = z.strictObject({
  id: SessionId,
  // Null until the first user message, then its first line until a model's title or a rename (which wins) replaces it.
  title: SessionTitle.nullable(),
  // The conversation messages go to. It changes when the user goes back (rewind); a client then moves to the new
  // conversation's routes and stream.
  activeConversationId: ConversationId,
  // The model and effort the next model request uses. A change applies from then on, also within a running turn.
  model: z.strictObject({
    provider: z.string().min(1).max(128),
    id: z.string().min(1).max(256),
    effort: ThinkingEffort,
  }),
  workspace: Workspace,
  // The account environment whose secrets the sandbox gets; null is the empty default.
  environment: EnvironmentName.nullable(),
  run: RunState,
  compaction: CompactionState.nullable(),
  compactionFailure: CompactionFailure.nullable(),
  pending: z
    .array(
      z.strictObject({
        operationId: OperationId,
        runId: RunId,
        mode: MessageMode,
        status: z.enum(['queued', 'running']),
        from: MessageFrom,
        // What was said, so every client can show a message before it enters the transcript. Only the server's own can be
        // empty: see `MessageFrom`.
        text: z.string().max(64_000),
        attachments: MessageAttachments,
      }),
    )
    .max(PENDING_INPUTS_LIMIT),
  // Registered repositories; registration is the authorization to fetch them. At most one is the base.
  repos: z.array(Repo).max(50),
  // Open questions to the user plus the most recent answered ones.
  questions: z.array(Question).max(FOLLOW_UP_LIMIT),
  // Open requests for network secrets plus the most recent decided ones. Never a value.
  secretRequests: z.array(SecretRequest).max(FOLLOW_UP_LIMIT),
  // The agent's task list, as of the conversation's current point.
  todos: z.array(Todo).max(TODO_LIMITS.tasks),
  // The agent's running background commands plus the most recent ended ones, newest first. A command that a tool call
  // handed over counts towards no limit.
  backgroundCommands: z.array(BackgroundCommand),
  usage: SessionUsage,
  // Set while the session is archived: it leaves the main list, and is deleted for good ARCHIVE_RETENTION_DAYS later,
  // or later still while a subagent that works in its sandbox is in use.
  // Sending it a message unarchives it.
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

// An archived session, its sandbox, files and state are deleted this many days after `archivedAt`, at the earliest.
export const ARCHIVE_RETENTION_DAYS = 30;

// Without a template the server uses its first one, without a model its configured one, and DEFAULT_EFFORT.
export const CreateSessionRequest = z.strictObject({
  operationId: OperationId,
  template: TemplateName.optional(),
  environment: EnvironmentName.optional(),
  repo: InitialRepo.optional(),
  model: ModelChoice.optional(),
});

// PATCH /v1/sessions/:sessionId. A model without an effort keeps the effort; see Session.model for when it applies.
export const UpdateSessionRequest = z
  .strictObject({ title: SessionTitle.optional(), model: ModelChoice.optional() })
  .refine((request) => request.title !== undefined || request.model !== undefined, 'Nothing to change');

export const CreateSessionResponse = z.strictObject({ operationId: OperationId, session: Session });
export const SessionParams = z.strictObject({ sessionId: SessionId });
export const OperationParams = SessionParams.extend({ operationId: OperationId });

// /v1/sessions/:sessionId/conversations/:conversationId/{messages,cancel,compact,rewind,snapshot,events,history}.
export const ConversationParams = SessionParams.extend({ conversationId: ConversationId });

export const PageQuery = z.strictObject({
  cursor: Cursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// GET /v1/sessions: the main list, or with `archived=true` the archived sessions, most recently archived first.
export const ListSessionsQuery = PageQuery.extend({ archived: z.stringbool().default(false) });

// A list row's preview is at most this many characters.
export const SESSION_PREVIEW_LIMIT = 200;

/** A row of the session list: enough to draw it and to open the session's active conversation without another call. */
export const SessionSummary = z.strictObject({
  id: SessionId,
  title: SessionTitle.nullable(),
  // The start of the newest message's text; null before the first message.
  preview: z.string().min(1).max(SESSION_PREVIEW_LIMIT).nullable(),
  run: RunState,
  // Questions and secret requests waiting on the user.
  openRequests: z.int().nonnegative(),
  activeConversationId: ConversationId,
  // The base repository, so a row can show it; null when the session has none. `name` is `owner/repo` on GitHub.
  baseRepo: z.strictObject({ url: Repo.shape.url, name: z.string().min(1) }).nullable(),
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  // The session's `updatedAt`: its newest committed message, or its last rewind if that is later.
  updatedAt: Timestamp,
});

export type SessionSummary = z.infer<typeof SessionSummary>;

// Newest `updatedAt` first, ties by ID. A page cursor is opaque.
export const ListSessionsResponse = z.strictObject({
  sessions: z.array(SessionSummary).max(100),
  nextCursor: Cursor.nullable(),
});

// Attachments are uploaded first (see attachments.ts); the text is still required.
export const SubmitMessageRequest = z.strictObject({
  operationId: OperationId,
  mode: MessageMode.default('reject'),
  text: MessageText.refine((text) => text.trim().length > 0, 'Message must not be blank'),
  attachments: MessageAttachments.optional(),
});

export const CancelRunRequest = z.strictObject({ operationId: OperationId, runId: RunId });

// Optional instructions steer what the summary keeps.
export const CompactRequest = z.strictObject({ instructions: z.string().min(1).max(10_000).optional() });

export const OperationReceipt = z.strictObject({
  operationId: OperationId,
  sessionId: SessionId,
  conversationId: ConversationId,
  runId: RunId,
  action: z.enum(['submit_message', 'cancel_run']),
  status: z.literal('accepted'),
  acceptedAt: Timestamp,
});

export const CancelRunResponse = OperationReceipt.extend({
  action: z.literal('cancel_run'),
  // Queued messages the cancellation withdrew, to put back in the editor with their attachments.
  restoredMessages: z
    .array(
      z.strictObject({
        operationId: OperationId,
        mode: MessageMode,
        text: SubmitMessageRequest.shape.text,
        attachments: MessageAttachments.default([]),
      }),
    )
    .max(PENDING_INPUTS_LIMIT)
    .default([]),
});

// Going back: the entry `before` names and every entry after it leave the conversation, which continues from just
// above it. The session's files and Git state are untouched.
export const RewindRequest = z.strictObject({ operationId: OperationId, before: EntryId });

// `conversationId` is the conversation that is active now: the session's `activeConversationId` from here on. The
// one the request named takes no more messages.
export const RewindReceipt = z.strictObject({
  operationId: OperationId,
  sessionId: SessionId,
  conversationId: ConversationId,
  action: z.literal('rewind_conversation'),
  status: z.literal('accepted'),
  acceptedAt: Timestamp,
});

/**
 * A conversation's state for a client that holds none of it: the session, the newest committed entries (older ones
 * through history, from `history.nextCursor`) and the live layer. GET .../snapshot returns it; `snapshot` events carry it.
 */
export const Snapshot = z.strictObject({
  conversationId: ConversationId,
  session: Session,
  history: HistoryResponse,
  live: LiveState,
});

// GET .../events?after=<entry ID>: resume after that committed entry. `Last-Event-ID` wins when both are sent.
export const EventsQuery = z.strictObject({ after: EntryId.optional() });

/**
 * GET /v1/sessions/:sessionId/conversations/:conversationId/events streams these as server-sent events: `event:` is
 * the kind and `data:` the JSON. What each means to a client, and how one resumes, is in README.md.
 */
export const SessionEvent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('snapshot'), snapshot: Snapshot }),
  z.strictObject({ kind: z.literal('session'), session: Session }),
  z.strictObject({
    kind: z.literal('entries'),
    after: EntryId.nullable(),
    entries: z.array(Entry).min(1).max(HISTORY_PAGE_LIMIT),
  }),
  z.strictObject({ kind: z.literal('live'), live: LiveState }),
]);

export type ApiErrorCode = z.infer<typeof ApiErrorCode>;
export type Session = z.infer<typeof Session>;
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequest>;
export type SubmitMessageRequest = z.infer<typeof SubmitMessageRequest>;
export type CancelRunRequest = z.infer<typeof CancelRunRequest>;
export type CompactRequest = z.infer<typeof CompactRequest>;
export type OperationReceipt = z.infer<typeof OperationReceipt>;
export type CancelRunResponse = z.infer<typeof CancelRunResponse>;
export type RewindRequest = z.infer<typeof RewindRequest>;
export type RewindReceipt = z.infer<typeof RewindReceipt>;
export type PageQuery = z.infer<typeof PageQuery>;
export type Snapshot = z.infer<typeof Snapshot>;
export type SessionEvent = z.infer<typeof SessionEvent>;
