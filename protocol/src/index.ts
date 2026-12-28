import { z } from 'zod';

import { Attachment, ATTACHMENT_LIMITS, MessageAttachments } from './attachments.ts';
import { BackgroundCommand } from './background.ts';
import { EnvironmentName, SecretRequest } from './environments.ts';
import { InitialRepo, Repo, RepoUrl } from './git.ts';
import { Question } from './interaction.ts';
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
import { Entry, HISTORY_PAGE_LIMIT, HistoryResponse, LiveState } from './transcript.ts';

export * from './models.ts';

export * from './primitives.ts';

export * from './senders.ts';

export * from './transcript.ts';

export const ApiErrorCode = z.enum([
  'unauthorized',
  'request_too_large',
  'invalid_request',
  'invalid_cursor',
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
  // A message or cancel sent to a conversation the session has moved off.
  'conversation_not_active',
  // A rewind's `before` names an entry that isn't in the conversation.
  'entry_not_found',
  // A message named an upload that isn't there: its file expired, or was never uploaded.
  'attachment_not_found',
  'background_command_not_found',
  // A files read named nothing the sandbox has, or a folder where a file belongs, or the reverse.
  'path_not_found',
  // A changes read named a repository the session hasn't registered, or left it out in a session without a base one.
  'repo_not_found',
  // A changes read named a branch, tag or commit the repository doesn't have, or had no base to compare with.
  'ref_not_found',
  // Over ATTACHMENT_LIMITS.fileBytes.
  'attachment_too_large',
  // No sign-in with ChatGPT or an MCP server is under way, or not one that this answer belongs to.
  'invalid_sign_in_code',
  // OpenAI refused the sign-in with ChatGPT, or couldn't be asked, or the person declined.
  'chatgpt_sign_in_failed',
  // GET /v1/account before sign-in has stored the account's GitHub profile.
  'github_identity_missing',
  // GET /v1/repositories, /v1/repositories/branches or /v1/github-app: GitHub failed or refused.
  'github_unavailable',
  // The same routes: GitHub doesn't know the key that the server signs in to it with, as its App.
  'github_app_refused',
  'operation_conflict',
  'run_not_active',
  'session_busy',
  'session_settling',
  // A rewind while the active conversation has a run, a queued message or a cancellation in flight.
  'session_not_idle',
  'input_queue_full',
  // The sandbox could not start now, also not for as long as the server waits. Nothing was started. Our own sandbox server
  // has no memory left for it, or a provider in the cloud can start none, allows no more starts for now, or has as many as
  // it allows at once.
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
  // The model's provider has no key, or nobody is signed in there.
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
  // `memory` on our own sandbox server, a `machine` in the cloud, `starts`, of which a plan there allows some an hour or a
  // day, or its `limit` on what goes on at once. `answer`: the sandboxes' provider gives none. `sandbox`: this one got
  // starts and didn't come up, so it is left alone for a while.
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
  // When it falls asleep if nothing needs it until then. Only while it is `running` and no work keeps it awake, and not
  // after a restart of the server, until the time is set again.
  sleepsAt: Timestamp.optional(),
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

export const MessageMode = z.enum(['reject', 'steer', 'followUp']);
const MessageText = z.string().max(64_000);

/** The files of a message that was sent, in its order. */
const SentAttachments = z.array(Attachment).max(ATTACHMENT_LIMITS.perMessage);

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

// `run`, `compacting` and `pending` describe the active conversation.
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
  // The run is having the older part of the conversation summarized, and goes on once that is done.
  compacting: z.boolean(),
  pending: z
    .array(
      z.strictObject({
        operationId: OperationId,
        runId: RunId,
        mode: MessageMode,
        status: z.enum(['queued', 'running']),
        from: MessageFrom,
        // What was said, so every client can show a message before it enters the transcript. Empty for one with only
        // attachments, and for some of the server's own: see `MessageFrom`.
        text: MessageText,
        attachments: SentAttachments,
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
  // The agent's running background commands plus the most recent ended ones, newest first. A command that a tool call
  // handed over counts towards no limit.
  backgroundCommands: z.array(BackgroundCommand),
  usage: SessionUsage,
  // How full the model's context is in the active conversation: what the provider counted for the newest answer, and an
  // estimate of what came since. It is summarized shortly before `limit`, which is null for a model that is no longer
  // known. `compactions` is how often that happened.
  context: z.strictObject({
    tokens: z.int().nonnegative(),
    limit: z.int().positive().nullable(),
    compactions: z.int().nonnegative(),
  }),
  // Set while the session is settled: the person is done with it, and it leaves the main list. It is kept until somebody
  // deletes it. Sending it a message unsettles it.
  settledAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

// Without a model the server uses its configured one, and DEFAULT_EFFORT.
export const CreateSessionRequest = z.strictObject({
  operationId: OperationId,
  environment: EnvironmentName.optional(),
  repo: InitialRepo.optional(),
  model: ModelChoice.optional(),
});

// PATCH /v1/sessions/:sessionId. A model without an effort keeps the effort; see Session.model for when it applies. The
// environment, or none with null, holds for commands that start afterwards, and for the session's subagents too.
export const UpdateSessionRequest = z
  .strictObject({
    title: SessionTitle.optional(),
    model: ModelChoice.optional(),
    environment: EnvironmentName.nullable().optional(),
  })
  .refine((request) => Object.values(request).some((value) => value !== undefined), 'Nothing to change');

export const CreateSessionResponse = z.strictObject({ operationId: OperationId, session: Session });
export const SessionParams = z.strictObject({ sessionId: SessionId });

// /v1/sessions/:sessionId/conversations/:conversationId/{messages,cancel,rewind,history}.
export const ConversationParams = SessionParams.extend({ conversationId: ConversationId });

export const PageQuery = z.strictObject({
  cursor: Cursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// GET /v1/sessions: the main list, or with `settled=true` the settled sessions, most recently settled first. `repo` keeps
// those with that base repository, or with `none` those without one.
export const ListSessionsQuery = PageQuery.extend({
  settled: z.stringbool().default(false),
  repo: z.union([z.literal('none'), RepoUrl]).optional(),
});

// A list row's preview is at most this many characters.
export const SESSION_PREVIEW_LIMIT = 200;

/** A row of the session list: enough to draw it and to open the session's active conversation without another call. */
export const SessionSummary = z.strictObject({
  id: SessionId,
  // The session whose agent made this one, a subagent. Null for a person's.
  parentId: SessionId.nullable(),
  title: SessionTitle.nullable(),
  // The start of the newest message's text; null before the first message.
  preview: z.string().min(1).max(SESSION_PREVIEW_LIMIT).nullable(),
  run: RunState,
  // Questions and secret requests waiting on the user.
  openRequests: z.int().nonnegative(),
  activeConversationId: ConversationId,
  // The base repository, so a row can show it; null when the session has none. `name` is `owner/repo` on GitHub.
  baseRepo: z.strictObject({ url: Repo.shape.url, name: z.string().min(1) }).nullable(),
  settledAt: Timestamp.nullable(),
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

// Attachments are uploaded first (see attachments.ts). A message with one needs no text.
export const SubmitMessageRequest = z
  .strictObject({
    operationId: OperationId,
    mode: MessageMode.default('reject'),
    text: MessageText,
    attachments: MessageAttachments.optional(),
  })
  .refine(
    ({ text, attachments = [] }) => text.trim().length > 0 || attachments.length > 0,
    'Message must not be blank',
  );

export const CancelRunRequest = z.strictObject({ operationId: OperationId, runId: RunId });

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
  // Queued messages the cancellation withdrew, to put back in the editor. Their attachments are the chat's own by now, and
  // can be named again in a message to it.
  restoredMessages: z
    .array(
      z.strictObject({
        operationId: OperationId,
        mode: MessageMode,
        text: MessageText,
        attachments: SentAttachments.default([]),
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
 * through history, from `history.nextCursor`) and the live layer. `snapshot` events carry it.
 */
export const Snapshot = z.strictObject({
  conversationId: ConversationId,
  session: Session,
  history: HistoryResponse,
  live: LiveState,
});

/** What happened to a conversation that a client follows (live.ts). `apply.ts` says how a client takes one in. */
export const SessionEvent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('snapshot'), snapshot: Snapshot }),
  z.strictObject({ kind: z.literal('session'), session: Session }),
  z.strictObject({
    kind: z.literal('entries'),
    // The newest entry the client holds, or null for none. When it holds another, it missed something.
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
export type OperationReceipt = z.infer<typeof OperationReceipt>;
export type CancelRunResponse = z.infer<typeof CancelRunResponse>;
export type RewindRequest = z.infer<typeof RewindRequest>;
export type RewindReceipt = z.infer<typeof RewindReceipt>;
export type PageQuery = z.infer<typeof PageQuery>;
export type Snapshot = z.infer<typeof Snapshot>;
export type SessionEvent = z.infer<typeof SessionEvent>;
