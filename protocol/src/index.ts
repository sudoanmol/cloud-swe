/**
 * Path: protocol/src/index.ts
 * Used by: the @cloud-swe/protocol package export; the server and any client, protocol/src/{native,storage,tools,views}.ts.
 * Purpose: The public API contract: sessions and their threads, the session list, messages, receipts, snapshots, events and error envelopes.
 */

/*
 * Tolerance: an older client must read a newer server. Every enum and tagged union in a response is open: a newer
 * server may add a value or a variant, and a client keeps an unknown enum value as its raw string and decodes an
 * unknown variant as unknown. A response field is only ever added, never renamed, retyped or removed, without a
 * protocol change. Request enums are closed: the server rejects a value it does not know.
 */

import { z } from 'zod';

import { MessageAttachments } from './attachments.ts';
import { BACKGROUND_LIMITS, BackgroundCommand } from './background.ts';
import { EnvironmentName } from './environments.ts';
import { InitialRepo, Repo } from './git.ts';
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
import {
  MessageMode,
  MessageText,
  PENDING_INPUTS_LIMIT,
  RunState,
  runUnderWay,
  SessionTitle,
  SessionUsage,
  SUBAGENT_LIMIT,
  Thread,
  ThreadModel,
  ThreadSummary,
} from './threads.ts';
import { Entry, HISTORY_PAGE_LIMIT, HistoryResponse, LiveState } from './transcript.ts';

export * from './primitives.ts';

export * from './threads.ts';

export * from './transcript.ts';

// A sandbox template from the server's allowlist (an E2B template name); never a sandbox ID or credential.
export const TemplateName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .brand<'TemplateName'>();

export const ApiErrorCode = z.enum([
  'unauthorized',
  'api_not_configured',
  'request_too_large',
  'invalid_request',
  'invalid_cursor',
  'unknown_template',
  'unknown_environment',
  'environment_not_found',
  // ENVIRONMENT_LIMITS: too many environments, variables or network secrets.
  'environment_limit',
  // One name can't be both a variable and a network secret in an environment.
  'secret_name_conflict',
  'invalid_host',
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
  // A rewind of a subagent's conversation, which only moves forward.
  'conversation_not_rewindable',
  'attachment_not_found',
  'background_command_not_found',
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
  'operation_conflict',
  'run_not_active',
  'session_busy',
  'compaction_running',
  'session_settling',
  // A rewind while the active conversation has a run, a queued message, a cancellation in flight or a compaction.
  'session_not_idle',
  'input_queue_full',
  // MAX_SANDBOXES sandboxes are already running; a new session or a resume has to wait.
  'sandbox_limit_reached',
  'sandbox_not_ready',
  'sandbox_unreachable',
  'sandbox_not_configured',
  'sandbox_creation_unconfirmed',
  // The sandbox service definitively refused to create a sandbox; nothing was created.
  'sandbox_refused',
  'model_unavailable',
  'message_unconfirmed',
  'cancel_unconfirmed',
  'internal_error',
]);

export const ApiError = z.strictObject({
  error: z.strictObject({
    code: ApiErrorCode,
    message: z.string().min(1),
  }),
});

export const Workspace = z.strictObject({
  id: WorkspaceId,
  // `deleted`: the sandbox is gone and can never run again.
  state: z.enum(['starting', 'running', 'stopped', 'unreachable', 'deleted']),
});

/** A session: the sandbox and what lives in it, the same whichever of its threads a client has open. */
export const Session = z.strictObject({
  id: SessionId,
  workspace: Workspace,
  // The account environment whose secrets the sandbox gets; null is the empty default.
  environment: EnvironmentName.nullable().default(null),
  // Registered repositories; registration is the authorization to fetch them. At most one is the base.
  repos: z.array(Repo).max(50).default([]),
  // The agent's running background commands plus the most recent ended ones, newest first.
  backgroundCommands: z
    .array(BackgroundCommand)
    .max(BACKGROUND_LIMITS.running + BACKGROUND_LIMITS.ended)
    .default([]),
  // Every thread's conversations.
  usage: SessionUsage,
  // The primary thread first, then subagents oldest first.
  threads: z
    .array(ThreadSummary)
    .min(1)
    .max(SUBAGENT_LIMIT + 1),
  createdAt: Timestamp,
  // The newest thread's `updatedAt`.
  updatedAt: Timestamp,
});

// Without a template the server uses the first one it allows, and without a model its configured one.
export const CreateSessionRequest = z.strictObject({
  operationId: OperationId,
  template: TemplateName.optional(),
  environment: EnvironmentName.optional(),
  repo: InitialRepo.optional(),
  model: ThreadModel.optional(),
});

export const RenameSessionRequest = z.strictObject({ title: SessionTitle });

export const CreateSessionResponse = z.strictObject({ operationId: OperationId, session: Session });
export const SessionParams = z.strictObject({ sessionId: SessionId });
export const OperationParams = SessionParams.extend({ operationId: OperationId });

// /v1/sessions/:sessionId/conversations/:conversationId/{messages,cancel,compact,rewind,snapshot,events,history}.
export const ConversationParams = SessionParams.extend({ conversationId: ConversationId });

export const PageQuery = z.strictObject({
  cursor: Cursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// A list row's preview is at most this many characters.
export const SESSION_PREVIEW_LIMIT = 200;

/**
 * A row of the session list: its primary thread, enough to draw it and to open that thread's active conversation without
 * another call. Subagents get no rows; `activeSubagents` counts those with a run under way.
 */
export const SessionSummary = z.strictObject({
  id: SessionId,
  title: SessionTitle.nullable(),
  // The start of the newest message's text; null before the first message.
  preview: z.string().min(1).max(SESSION_PREVIEW_LIMIT).nullable(),
  run: RunState,
  // Questions and secret requests waiting on the user.
  openRequests: z.int().nonnegative(),
  activeConversationId: ConversationId,
  activeSubagents: z.int().nonnegative(),
  createdAt: Timestamp,
  // The session's `updatedAt`.
  updatedAt: Timestamp,
});

export type SessionSummary = z.infer<typeof SessionSummary>;

/** The parts of a session its list row is made from. */
export type SessionSummarySource = Pick<Session, 'id' | 'threads' | 'createdAt' | 'updatedAt'>;

/** The list row for a session, given the preview its primary thread's transcript yields. */
export function sessionSummary(session: SessionSummarySource, preview: string | null): SessionSummary {
  const [primary] = session.threads;

  if (!primary) throw new Error('A session has a primary thread');

  return SessionSummary.parse({
    id: session.id,
    title: primary.title,
    preview,
    run: primary.run,
    openRequests: primary.openRequests,
    activeConversationId: primary.activeConversationId,
    activeSubagents: session.threads.filter((thread) => thread.kind === 'subagent' && runUnderWay(thread.run)).length,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  });
}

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

// `includeSubagents` also cancels the runs of the thread's subagents.
export const CancelRunRequest = z.strictObject({
  operationId: OperationId,
  runId: RunId,
  includeSubagents: z.boolean().default(false),
});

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

// `conversationId` is the conversation that is active now: the thread's `activeConversationId` from here on. The one
// the request named takes no more messages.
export const RewindReceipt = z.strictObject({
  operationId: OperationId,
  sessionId: SessionId,
  conversationId: ConversationId,
  action: z.literal('rewind_conversation'),
  status: z.literal('accepted'),
  acceptedAt: Timestamp,
});

/**
 * A conversation's state for a client that holds none of it: the session, the thread the conversation belongs to, the
 * newest committed entries (older ones through history, from `history.nextCursor`) and the live layer. GET .../snapshot
 * returns it; `snapshot` events carry it.
 */
export const Snapshot = z.strictObject({
  conversationId: ConversationId,
  session: Session,
  thread: Thread,
  history: HistoryResponse,
  live: LiveState,
});

// GET .../events?after=<entry ID>: resume after that committed entry. `Last-Event-ID` wins when both are sent.
export const EventsQuery = z.strictObject({ after: EntryId.optional() });

/**
 * GET /v1/sessions/:sessionId/conversations/:conversationId/events streams these as server-sent events: `event:` is
 * the kind and `data:` the JSON. Events are ordered within a connection.
 *
 * - `snapshot` replaces everything the client holds live for the conversation: the session, the thread, the committed
 *   tail and the live layer. Older pages it fetched through history stay cached by entry ID. A connection starts with one unless it
 *   resumes, and the server may send one at any other time (a reset) when it cannot express a change as the events
 *   below, so a client accepts it whenever it comes.
 * - `session` replaces the session. It doubles as the heartbeat, at least every 15 seconds, because the workspace
 *   state changes without a transcript change. Sent when the session changed, and on every heartbeat.
 * - `thread` replaces the thread the conversation belongs to: its run, queue, requests and todos. Sent when it changed.
 * - `entries` carries committed entries in transcript order. Each replaces the entry with the same ID if the client
 *   holds it, and is appended otherwise. `after` is the newest committed entry ID this connection had sent before it
 *   (null if none); a client whose own newest entry differs has missed some, and reconnects.
 * - `live` replaces the live layer whole: the streaming message and running tools. Sent at most about every 100 ms.
 *
 * Within one frame the events come as `entries`, `live`, `thread`, `session`, so a run never shows as ended before its
 * last entry.
 *
 * Resume: `snapshot` and `entries` events set the SSE `id:` to the newest committed entry they leave the client with;
 * other events set none, so the last one stands. A reconnect sends it as `Last-Event-ID` (EventSource does) or as
 * `?after=` (a fresh connection from a cached transcript). When that ID is a committed entry of this conversation and
 * at most HISTORY_PAGE_LIMIT entries behind the newest, the stream starts with `session` and `thread`, then `entries`
 * after it (none when it is the newest), then `live`. Otherwise, or with no ID, it starts with `snapshot`.
 */
export const SessionEvent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('snapshot'), snapshot: Snapshot }),
  z.strictObject({ kind: z.literal('session'), session: Session }),
  z.strictObject({ kind: z.literal('thread'), thread: Thread }),
  z.strictObject({
    kind: z.literal('entries'),
    after: EntryId.nullable(),
    entries: z.array(Entry).min(1).max(HISTORY_PAGE_LIMIT),
  }),
  z.strictObject({ kind: z.literal('live'), live: LiveState }),
]);

// Internal reconciliation record, not a public shell-execution endpoint.
export const CommandIdentity = z.strictObject({ workspaceId: WorkspaceId, operationId: OperationId });

const commandOutput = { output: z.string().max(8192), outputBytes: z.number().int().nonnegative() };

// Only open commands can be cancelled or watched for liveness; terminal variants cannot represent either.
const openCommand = {
  identity: CommandIdentity,
  cancelRequested: z.boolean(),
  heartbeat: z.int().nonnegative(),
  lastSeenAt: z.number().nonnegative(),
  ...commandOutput,
};

export const OpenCommandRecord = z.discriminatedUnion('kind', [
  z.strictObject({ ...openCommand, kind: z.literal('prepared') }),
  z.strictObject({ ...openCommand, kind: z.literal('running') }),
  z.strictObject({ ...openCommand, kind: z.literal('uncertain'), reason: z.string().min(1) }),
]);

export const CommandRecord = z.discriminatedUnion('kind', [
  ...OpenCommandRecord.options,
  z.strictObject({ kind: z.literal('not_started'), identity: CommandIdentity, reason: z.string().min(1) }),
  z.strictObject({
    ...commandOutput,
    kind: z.literal('exited'),
    identity: CommandIdentity,
    exitCode: z.int(),
    termination: z.enum(['exit', 'cancelled', 'timeout']),
  }),
  // The supervisor is gone or never ran. A cancel marker stops a late start, but work it began may have happened.
  z.strictObject({ ...commandOutput, kind: z.literal('lost'), identity: CommandIdentity, reason: z.string().min(1) }),
]);

export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export type ApiError = z.infer<typeof ApiError>;

export type Session = z.infer<typeof Session>;

export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

export type RenameSessionRequest = z.infer<typeof RenameSessionRequest>;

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

export type CommandRecord = z.infer<typeof CommandRecord>;
