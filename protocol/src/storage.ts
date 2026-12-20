/**
 * Path: protocol/src/storage.ts
 * Used by: the @cloud-swe/protocol/storage package export.
 * Purpose: Durable Object record schemas, each its kind's own shape rather than a public API schema. Never sent to clients.
 */

import { z } from 'zod';

import { ATTACHMENT_LIMITS, ImageMediaType } from './attachments.ts';
import { EnvironmentName, SecretName, SecretRequest } from './environments.ts';
import { BranchName, Repo } from './git.ts';
import {
  AttachmentId,
  CommandRecord,
  FollowUpOrigin,
  OperationId,
  PENDING_INPUTS_LIMIT,
  RunId,
  Session,
  SessionId,
  SessionSummary,
  TemplateName,
  ThinkingEffort,
  Timestamp,
  WorkspaceId,
} from './index.ts';
import { Question } from './interaction.ts';

const Model = z.object({ provider: z.string(), id: z.string() });

// A creation's model with the effort it asked for, or (as granted) the effort the session starts with.
const RequestedModel = Model.extend({ effort: ThinkingEffort.optional() });

const GrantedModel = Model.extend({ effort: ThinkingEffort });

const MessageMode = z.enum(['reject', 'steer', 'followUp']);

const WorkspaceProvider = z.enum(['docker', 'e2b']);

export const StoredSession = z.object({
  id: SessionId,
  // The active Pi conversation, `Session.activeConversationId`: the root until a rewind makes its fork active.
  // `rewoundAt` is the time of the last rewind, which counts as activity; absent on a session never rewound.
  runtime: z.object({ conversationId: z.string(), rewoundAt: Timestamp.optional() }),
  model: Model,
  workspace: z.object({ id: WorkspaceId }),
  environment: EnvironmentName.nullable(),
  title: z.string().nullable(),
  // Set with the provisional title, the first user message's first line: that message's operation ID, whose text a
  // model is asked to title. Null before that message, and from when a model's title or a rename replaces it for good.
  // A session stored before this field existed reads as null and keeps the title it has: the one exception to "no
  // backward compatibility", so the owner's existing chats still open (Decisions, 2026-12-12).
  titleFrom: OperationId.nullable().default(null),
  // `Session.archivedAt`: set by archiving, cleared by unarchiving or a new message.
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});

export type StoredSession = z.infer<typeof StoredSession>;

export const SessionCreation = z.object({
  // What the client sent, so a retry with another body under the same operation ID is told apart.
  request: z.object({
    operationId: OperationId,
    template: TemplateName.optional(),
    environment: EnvironmentName.optional(),
    repo: z.object({ url: z.string(), branch: BranchName.optional() }).optional(),
    model: RequestedModel.optional(),
  }),
  // What the session got: the request's template, model and effort, or the server's defaults for those it left out.
  template: TemplateName,
  model: GrantedModel,
  sessionId: SessionId,
  workspaceId: WorkspaceId,
  createdAt: Timestamp,
});

export type SessionCreation = z.infer<typeof SessionCreation>;

// Server-only mapping from the app workspace to the backend's own sandbox identity. Not stored on its own.
export const WorkspaceRecord = z.strictObject({
  id: WorkspaceId,
  sessionId: SessionId,
  provider: WorkspaceProvider,
  sandboxId: z.string().min(1).max(128),
});

export type WorkspaceRecord = z.infer<typeof WorkspaceRecord>;

// The catalog's stored entry: the binding plus what it last observed. `running` counts toward MAX_SANDBOXES.
// `deleting` is claimed before the provider delete, so a message arriving meanwhile gets a replacement and the sweep retries until the provider confirms `deleted`.
export const WorkspaceEntry = z.object({
  id: WorkspaceId,
  sessionId: SessionId,
  provider: WorkspaceProvider,
  sandboxId: z.string().min(1).max(128),
  state: z.enum(['running', 'stopped', 'deleting', 'deleted']),
  lastActiveAt: Timestamp,
});

export type WorkspaceEntry = z.infer<typeof WorkspaceEntry>;

export const NOTICE_LIMIT = 4000;

const MessageReceipt = z.object({
  operationId: OperationId,
  sessionId: SessionId,
  conversationId: z.string(),
  runId: RunId,
  action: z.literal('submit_message'),
  status: z.literal('accepted'),
  acceptedAt: Timestamp,
});

const Attachments = z.array(AttachmentId).optional();

// Receipt identity is reserved before Pi dispatch, but returned only after native admission.
export const MessageOperation = z.object({
  // The session's model is not kept here: it can change between messages, so a retry is matched by its request alone.
  request: z.object({ operationId: OperationId, mode: MessageMode, text: z.string(), attachments: Attachments }),
  receipt: MessageReceipt,
  state: z.enum(['prepared', 'accepted']),
  // Server-written context for the model, delivered as its own transcript entry before this message. Never part of
  // `request`, so operation identity and receipts stay based on what the client sent.
  notice: z.string().min(1).max(NOTICE_LIMIT).optional(),
  // Written by the server (a question answer or a secret request's outcome), not typed by the user, so a cancellation
  // never hands it back to the editor and the transcript projects its structured origin directly.
  followUp: FollowUpOrigin.optional(),
  // The attachments this message first marked sent. Kept with the intent, since a retry finds them marked already and
  // could not tell they are its own: a refusal on any attempt hands exactly these back to the unsent uploads.
  marked: Attachments,
});

export type MessageOperation = z.infer<typeof MessageOperation>;

export const CancelOperation = z.object({
  request: z.object({ operationId: OperationId, runId: RunId }),
  messageOperationIds: z.array(OperationId).min(1).max(PENDING_INPUTS_LIMIT),
  // Queued server-written messages the cancellation withdraws. Their text is kept as a notice for the model.
  withdrawnSystemIds: z.array(OperationId).max(PENDING_INPUTS_LIMIT),
  receipt: MessageReceipt.extend({
    action: z.literal('cancel_run'),
    restoredMessages: z.array(
      z.object({ operationId: OperationId, mode: MessageMode, text: z.string(), attachments: Attachments }),
    ),
  }),
  state: z.enum(['prepared', 'accepted']),
});

export type CancelOperation = z.infer<typeof CancelOperation>;

// A rewind, written once in the transaction that moves the session to the fork: a retry reads its receipt back.
export const RewindOperation = z.object({
  // The conversation the client named and the entry it cut before.
  request: z.object({ operationId: OperationId, conversationId: z.string(), before: z.string() }),
  receipt: z.object({
    operationId: OperationId,
    sessionId: SessionId,
    conversationId: z.string(),
    action: z.literal('rewind_conversation'),
    status: z.literal('accepted'),
    acceptedAt: Timestamp,
  }),
});

export type RewindOperation = z.infer<typeof RewindOperation>;

// A conversation's newest admitted message (key `currentMessage`) or cancellation (key `currentCancellation`), by
// conversation ID, so a run or a cancellation in one conversation never reads or overwrites another's.
export const ConversationPointers = z.object({ conversations: z.record(z.string(), OperationId) });

export type ConversationPointers = z.infer<typeof ConversationPointers>;

// One file of an attachment in R2: its object key, type, size, and the MD5 R2 computed, which tells a retry's bytes
// from other bytes.
const StoredImageFile = z.strictObject({
  key: z.string().min(1),
  mediaType: ImageMediaType,
  bytes: z.int().positive(),
  md5: z.string().regex(/^[0-9a-f]{32}$/),
});

// An attachment (key `attachment:<attachmentId>`): its files, each set when uploaded, and whether a message has named
// it. A sent attachment stays for the session's life, since every later model request fetches it again. A tool's image
// is one too, sent from the start. `withheld` is the note the model gets in place of an image it would refuse; an
// upload is checked before it is stored, so its note is always null.
export const StoredAttachment = z.object({
  model: StoredImageFile.optional(),
  original: StoredImageFile.optional(),
  sent: z.boolean(),
  withheld: z.string().min(1).nullable(),
});

export type StoredAttachment = z.infer<typeof StoredAttachment>;

export type StoredImageFile = z.infer<typeof StoredImageFile>;

// Attachments no message has named that a session keeps; a new one past it removes the oldest. Four messages' worth.
export const UNSENT_UPLOAD_LIMIT = 4 * ATTACHMENT_LIMITS.perMessage;

// The IDs of the session's unsent attachments, oldest first (key `uploads`).
export const StoredUploads = z.object({ ids: z.array(AttachmentId).max(UNSENT_UPLOAD_LIMIT) });

export type StoredUploads = z.infer<typeof StoredUploads>;

// R2 keys of evicted or duplicate attachment files still owed a delete (key `pending-file-deletes`). A key leaves
// once R2 confirms its delete, so the list is normally empty or absent.
export const StoredFileDeletes = z.object({ keys: z.array(z.string().min(1)) });

export type StoredFileDeletes = z.infer<typeof StoredFileDeletes>;

// A history cursor: bound to one conversation, so it is refused on another.
export const HistoryPosition = z.strictObject({
  sessionId: SessionId,
  conversationId: z.string(),
  native: z.strictObject({
    after: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    order: z.literal('descending'),
  }),
});

export type HistoryPosition = z.infer<typeof HistoryPosition>;

// Only the SHA-256 of the per-session Git capability token is stored.
// `installed` turns true once the sandbox's git config is known to hold the token. Until then the token is valid, since
// the write may have landed, but it never counts as the sandbox's current one.
const GitToken = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.number().nonnegative(),
  installed: z.boolean(),
});

// Every unexpired token stays valid, newest last, so a Git command that started under any of them can finish. Bounded.
export const GIT_TOKEN_LIMIT = 16;

// Bound to the sandbox it was written into: a token copied out of a replaced sandbox is refused.
export const GitAccess = z.object({ workspaceId: WorkspaceId, tokens: z.array(GitToken).min(1).max(GIT_TOKEN_LIMIT) });

export type GitAccess = z.infer<typeof GitAccess>;

// What was last applied to which sandbox (key `sandboxSync`). `setupVersion` is set once the egress daemon is installed.
export const SandboxSync = z.strictObject({
  workspaceId: WorkspaceId,
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  root: z.string(),
  setupVersion: z.string().optional(),
});

export type SandboxSync = z.infer<typeof SandboxSync>;

// Network capability token (key `netAccess`): stored in full so the daemon config can be rewritten on environment
// changes; `installed` turns true once the daemon confirms the config holding it.
const NetworkToken = z.strictObject({
  token: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.number().nonnegative(),
  installed: z.boolean(),
});

export const NET_TOKEN_LIMIT = 16;

export const NetworkAccess = z.strictObject({
  workspaceId: WorkspaceId,
  tokens: z.array(NetworkToken).min(1).max(NET_TOKEN_LIMIT),
});

export type NetworkAccess = z.infer<typeof NetworkAccess>;

// The session's registered repositories and its single base pointer (key `repos`): non-empty iff `baseUrl` names one.
const StoredRepoEntry = z.object({ url: z.string(), path: z.string() });

export const StoredRepos = z
  .object({ repos: z.array(StoredRepoEntry).max(50), baseUrl: z.string().nullable() })
  .refine((value) =>
    value.repos.length === 0 ? value.baseUrl === null : value.repos.some((repo) => repo.url === value.baseUrl),
  );

export type StoredRepos = z.infer<typeof StoredRepos>;

export const StoredRepo = StoredRepoEntry.extend({ base: z.boolean() });

export type StoredRepo = z.infer<typeof StoredRepo>;

// `delivered` records that the follow-up message for a decision, answer or outcome reached message admission.
// `afterEntry` is the ID of the conversation's newest entry when the request was filed (0 for none): a rewind before
// entry B removes the requests with `afterEntry >= B`, which were filed in the part it cuts.
const afterEntry = z.int().nonnegative();

const questionFields = {
  id: z.uuid(),
  questions: z.array(
    z.object({
      question: z.string(),
      header: z.string(),
      options: z.array(z.object({ label: z.string(), description: z.string(), preview: z.string().optional() })),
      multiSelect: z.boolean(),
    }),
  ),
  createdAt: Timestamp,
};

export const StoredQuestion = z.object({
  question: z.discriminatedUnion('state', [
    z.object({ ...questionFields, state: z.literal('pending') }),
    z.object({
      ...questionFields,
      state: z.literal('answered'),
      answers: z.array(
        z.object({
          questionIndex: z.int().nonnegative(),
          selected: z.array(z.string()),
          text: z.string().optional(),
          notes: z.string().optional(),
        }),
      ),
      globalNote: z.string().optional(),
      decidedAt: Timestamp,
    }),
    z.object({ ...questionFields, state: z.literal('declined'), decidedAt: Timestamp }),
  ]),
  delivered: z.boolean(),
  afterEntry,
});

export type StoredQuestion = z.infer<typeof StoredQuestion>;

const secretRequestFields = {
  id: z.uuid(),
  environment: EnvironmentName,
  name: SecretName,
  hosts: z.array(z.string()),
  header: z.string(),
  reason: z.string(),
  createdAt: Timestamp,
};

export const StoredSecretRequest = z.object({
  request: z.discriminatedUnion('state', [
    z.object({ ...secretRequestFields, state: z.literal('pending') }),
    z.object({
      ...secretRequestFields,
      state: z.literal('provided'),
      confirmedHosts: z.array(z.string()),
      decidedAt: Timestamp,
    }),
    z.object({ ...secretRequestFields, state: z.literal('declined'), decidedAt: Timestamp }),
  ]),
  delivered: z.boolean(),
  afterEntry,
});

export type StoredSecretRequest = z.infer<typeof StoredSecretRequest>;

// The Catalog's copy of a session's list row, written by the session when its summary changes, so the list reads only
// the Catalog. `summaryView` makes the public row.
export const StoredSessionSummary = z.object({
  sessionId: SessionId,
  activeConversationId: z.string(),
  title: z.string().nullable(),
  preview: z.string().nullable(),
  baseRepo: z.object({ url: z.string(), name: z.string() }).nullable(),
  run: z.looseObject({ kind: z.string() }),
  openRequests: z.int().nonnegative(),
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export type StoredSessionSummary = z.infer<typeof StoredSessionSummary>;

// The list's order key and page position: newest activity first, then by session ID.
export const SummaryListPosition = z.string().regex(/^activity:\d{4}-\d{2}-\d{2}T[0-9:.]+Z:[0-9a-f-]{36}$/);

// An archived session's order key and page position in the archived list: newest `archivedAt` first, then by ID.
export const ArchivedListPosition = z.string().regex(/^archived:\d{4}-\d{2}-\d{2}T[0-9:.]+Z:[0-9a-f-]{36}$/);

// The Catalog's tombstone for a session being deleted (key `deleted:<sessionId>`), kept after the deletion completes so
// nothing can bring the session back. `tornDownAt` is the first Thread teardown; `completedAt` is set once its files,
// sandboxes and a second teardown are done.
export const StoredSessionDeletion = z.object({
  sessionId: SessionId,
  requestedAt: Timestamp,
  tornDownAt: Timestamp.nullable(),
  completedAt: Timestamp.nullable(),
});

export type StoredSessionDeletion = z.infer<typeof StoredSessionDeletion>;

// A background command (background.ts), keyed `background:<id>`, with a tool call's command state machine as `record`.
export const StoredBackgroundCommand = z.object({
  id: z.uuid(),
  command: z.string(),
  cwd: z.string(),
  conversationId: z.string(),
  startedAt: Timestamp,
  record: CommandRecord,
  checkedAt: Timestamp.nullable(),
});

export type StoredBackgroundCommand = z.infer<typeof StoredBackgroundCommand>;

// The app's sign-in code, kept in the Credentials DO until it is exchanged once or expires.
export const StoredSignInCode = z.object({
  codeChallenge: z.string(),
  token: z.string(),
  expiresAt: z.number().nonnegative(),
});

export type StoredSignInCode = z.infer<typeof StoredSignInCode>;

// Projections: the public shape of each stored record. Each names the fields it passes, so a stored-only field never
// reaches a client, and a public schema change fails here rather than in storage.

export const questionView = (question: StoredQuestion['question']): Question => Question.parse(question);

export const secretRequestView = (request: StoredSecretRequest['request']): SecretRequest =>
  SecretRequest.parse(request);

export const repoView = ({ url, path, base }: StoredRepo): Repo => Repo.parse({ url, path, base });

export const summaryView = (row: StoredSessionSummary): SessionSummary =>
  SessionSummary.parse({
    id: row.sessionId,
    title: row.title,
    preview: row.preview,
    run: row.run,
    openRequests: row.openRequests,
    activeConversationId: row.activeConversationId,
    baseRepo: row.baseRepo,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

/** What the public session reads live rather than from its stored record. */
export type SessionLive = Omit<
  z.input<typeof Session>,
  'id' | 'title' | 'activeConversationId' | 'workspace' | 'environment' | 'archivedAt' | 'createdAt'
> & {
  workspaceState: Session['workspace']['state'];
};

export function sessionView(stored: StoredSession, { workspaceState, ...live }: SessionLive): Session {
  return Session.parse({
    ...live,
    id: stored.id,
    title: stored.title,
    activeConversationId: stored.runtime.conversationId,
    workspace: { id: stored.workspace.id, state: workspaceState },
    environment: stored.environment,
    archivedAt: stored.archivedAt,
    createdAt: stored.createdAt,
  });
}
