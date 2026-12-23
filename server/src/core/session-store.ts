import {
  SessionTitle,
  sessionTitle,
  AttachmentId,
  MessageMode,
  OperationId,
  PENDING_INPUTS_LIMIT,
  RunId,
  SessionId,
  Timestamp,
  WorkspaceId,
} from '@cloud-swe/protocol';
import { EnvironmentName } from '@cloud-swe/protocol/environments';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';

export const StoredSession = z.object({
  id: SessionId,
  // The active Pi conversation, `Session.activeConversationId`: the root until a rewind makes its fork active.
  // `rewoundAt` is the time of the last rewind, which counts as activity; absent on a session never rewound.
  runtime: z.object({ conversationId: z.string(), rewoundAt: Timestamp.optional() }),
  workspace: z.object({ id: WorkspaceId }),
  environment: EnvironmentName.nullable(),
  title: z.string().nullable(),
  // Set with the provisional title, the first user message's first line: that message's operation ID, whose text a
  // model is asked to title. Null before that message, and from when a model's title or a rename replaces it for good.
  titleFrom: OperationId.nullable(),
  // `Session.archivedAt`: set by archiving, cleared by unarchiving or a new message.
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});

export type StoredSession = z.infer<typeof StoredSession>;

// One element of the session's repository list. `cloning` is the Pi task of the git_clone call that registered it, until
// that call ends: a replay of it then knows the registration is its own.
export const StoredRepo = z.object({
  url: z.string(),
  path: z.string(),
  base: z.boolean(),
  cloning: z.int().optional(),
});

export type StoredRepo = z.infer<typeof StoredRepo>;

// What the list shows of a session beyond its own record: the state of its run, how many requests wait on the user, the
// start of its newest message and the time of its last activity. `run` is a `Session['run']`.
export const StoredActivity = z.object({
  preview: z.string().nullable(),
  run: z.looseObject({ kind: z.string() }),
  openRequests: z.int().nonnegative(),
  updatedAt: Timestamp,
});

export type StoredActivity = z.infer<typeof StoredActivity>;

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
  // never hands it back to the editor.
  system: z.literal(true).optional(),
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
type OperationKind = 'message' | 'cancel' | 'rewind';
type Column = 'record' | 'repos' | 'activity' | 'sandbox_sync' | 'pending_notice';

const Repos = z.array(StoredRepo).max(50);

/** The session archived, keeping the first time on a repeat, or unarchived. */
const withArchive = (session: StoredSession, archived: boolean): StoredSession => ({
  ...session,
  archivedAt: archived ? (session.archivedAt ?? new Date().toISOString()) : null,
});

/**
 * Every method is one synchronous read or write. A caller that needs several as one wraps them in `transaction`, and
 * nothing else in the server runs in between.
 */
export class SessionStore {
  readonly db: StateDb;
  readonly id: string;

  constructor(db: StateDb, id: string) {
    this.db = db;
    this.id = id;
  }

  transaction<T>(work: () => T extends Promise<infer _> ? never : T): T {
    return this.db.transaction(work);
  }

  private column(name: Column): string | null | undefined {
    return this.db.sql
      .query<{ value: string | null }, [string]>(`SELECT ${name} AS value FROM sessions WHERE id = ?`)
      .get(this.id)?.value;
  }

  /** Writes to the session's row. One whose session was deleted meanwhile writes nothing. */
  private setColumn(name: Column, value: string | null) {
    this.db.sql.query(`UPDATE sessions SET ${name} = ? WHERE id = ?`).run(value, this.id);
  }

  /** Undefined for a session that was never set up, or has been deleted. */
  session(): StoredSession | undefined {
    const record = this.column('record');

    return record ? decode(StoredSession, record) : undefined;
  }

  requireSession(): StoredSession {
    const session = this.session();

    if (!session) throw new Error('The session does not exist');

    return session;
  }

  /** The session's first write: from here on it exists, is listed, and has the repository it was created with. */
  createSession(session: z.input<typeof StoredSession>, repos: StoredRepo[]) {
    const activity = { preview: null, run: { kind: 'idle' }, openRequests: 0, updatedAt: session.createdAt };

    this.db.sql
      .query('INSERT INTO sessions (id, record, repos, activity) VALUES (?, ?, ?, ?)')
      .run(this.id, encode(StoredSession, session), encode(Repos, repos), encode(StoredActivity, activity));
  }

  saveSession(session: z.input<typeof StoredSession>) {
    this.setColumn('record', encode(StoredSession, session));
  }

  /** Removes the session and everything in the main database that belongs to it. */
  deleteSession() {
    this.db.sql.query('DELETE FROM sessions WHERE id = ?').run(this.id);
  }

  /** Renames, archives or unarchives the session. */
  changeSession(change: { title?: string; archived?: boolean }) {
    this.transaction(() => {
      const saved = this.requireSession();
      // A rename ends the provisional title, so a model's title arriving later is dropped.
      const titled = change.title === undefined ? saved : { ...saved, title: change.title, titleFrom: null };
      this.saveSession(change.archived === undefined ? titled : withArchive(titled, change.archived));
    });
  }

  /**
   * Stores a model's title for the message `from` names, only while the title is still that message's provisional one:
   * a rename, or an earlier model title, already ended it. True when it was stored; a title `SessionTitle` refuses throws.
   */
  nameSession(from: string, title: string): boolean {
    return this.transaction(() => {
      const session = this.session();

      if (session?.titleFrom !== from) return false;
      this.saveSession({ ...session, title: SessionTitle.parse(title), titleFrom: null });

      return true;
    });
  }

  repos(): StoredRepo[] {
    return decode(Repos, this.column('repos') ?? '[]');
  }

  saveRepos(repos: StoredRepo[]) {
    this.setColumn('repos', encode(Repos, repos));
  }

  /** What the list row shows from Pi, as sessions/projection.ts last saved it. */
  activity(): StoredActivity {
    return decode(StoredActivity, this.column('activity') ?? 'null');
  }

  saveActivity(activity: z.input<typeof StoredActivity>) {
    this.setColumn('activity', encode(StoredActivity, activity));
  }

  /** Whether Pi may have work, for a restarted server to go on with. */
  setAwake(awake: boolean) {
    this.db.sql.query('UPDATE sessions SET awake = ? WHERE id = ?').run(awake, this.id);
  }

  /** What environments/sync.ts last applied, as it wrote it. */
  sandboxSync(): string | null {
    return this.column('sandbox_sync') ?? null;
  }

  saveSandboxSync(json: string) {
    this.setColumn('sandbox_sync', json);
  }

  /** A notice for the next admitted message, set when the session's sandbox is replaced. */
  notice(): string | undefined {
    return this.column('pending_notice') ?? undefined;
  }

  /** Binds the session to its replacement sandbox and queues the notice, as one write. */
  rebindWorkspace(workspaceId: StoredSession['workspace']['id'], notice: string) {
    this.transaction(() => {
      const session = this.requireSession();

      // A concurrent message may have bound it already, and its notice may be delivered by now. Bind once.
      if (session.workspace.id === workspaceId) return;
      this.saveSession({ ...session, workspace: { id: workspaceId } });
      this.setColumn('pending_notice', notice);
    });
  }

  private operation<S extends z.ZodType>(schema: S, kind: OperationKind, id: string): z.output<S> | undefined {
    return this.db.record(
      schema,
      'SELECT record FROM operations WHERE session_id = ? AND id = ? AND kind = ?',
      this.id,
      id,
      kind,
    );
  }

  private currentOperation<S extends z.ZodType>(
    schema: S,
    kind: OperationKind,
    conversationId: string,
  ): z.output<S> | undefined {
    return this.db.record(
      schema,
      `SELECT record FROM operations WHERE session_id = ? AND kind = ? AND conversation_id = ?
       ORDER BY seq DESC LIMIT 1`,
      this.id,
      kind,
      conversationId,
    );
  }

  /** Writes an operation, or its newer state: a rewrite keeps its place in the order. */
  private putOperation(
    kind: OperationKind,
    { request, receipt }: { request: { operationId: string }; receipt: { conversationId: string } },
    record: string,
  ) {
    this.db.sql
      .query(
        `INSERT INTO operations (session_id, id, kind, conversation_id, record) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, id) DO UPDATE SET record = excluded.record WHERE kind = excluded.kind`,
      )
      .run(this.id, request.operationId, kind, receipt.conversationId, record);
  }

  /** What the operation ID already names in this session, if anything. */
  operationKind(id: string): OperationKind | undefined {
    return this.db.sql
      .query<{ kind: OperationKind }, [string, string]>('SELECT kind FROM operations WHERE session_id = ? AND id = ?')
      .get(this.id, id)?.kind;
  }

  message(id: string): MessageOperation | undefined {
    return this.operation(MessageOperation, 'message', id);
  }

  requireMessage(id: string): MessageOperation {
    const operation = this.message(id);

    if (!operation) throw new Error('Missing message');

    return operation;
  }

  /** The conversation's newest admitted message. */
  currentMessage(conversationId: string): MessageOperation | undefined {
    return this.currentOperation(MessageOperation, 'message', conversationId);
  }

  private saveMessage(operation: MessageOperation) {
    this.putOperation('message', operation, encode(MessageOperation, operation));
  }

  /**
   * Records a message's intent before Pi has it, which makes it its conversation's current one and the session awake. A
   * pending notice moves into the intent. A new message unarchives the session, so an archived one holds no message
   * admitted since.
   */
  admitMessage(operation: MessageOperation) {
    this.transaction(() => {
      this.saveMessage(operation);
      this.setAwake(true);

      if (operation.notice) this.setColumn('pending_notice', null);
      const session = this.requireSession();

      if (session.archivedAt !== null) this.saveSession(withArchive(session, false));
    });
  }

  /**
   * Confirms an admitted intent. The first user message gives a session that has no title yet its provisional title,
   * that message's first line, and marks the message as the one a model titles.
   */
  acceptMessage(operation: MessageOperation) {
    if (operation.state === 'accepted') return;

    this.transaction(() => {
      this.saveMessage({ ...operation, state: 'accepted' });

      if (operation.system) return;
      const session = this.requireSession();

      if (session.title !== null) return;
      const titleFrom = operation.request.operationId;
      const title = sessionTitle(operation.request.text);
      this.saveSession({ ...session, title: title || null, titleFrom });
    });
  }

  /** Takes back a refused message, so its conversation's current one is the message before it again. */
  withdrawMessage(id: string) {
    this.db.sql.query("DELETE FROM operations WHERE session_id = ? AND id = ? AND kind = 'message'").run(this.id, id);
  }

  cancellation(id: string): CancelOperation | undefined {
    return this.operation(CancelOperation, 'cancel', id);
  }

  /** The conversation's newest admitted cancellation. */
  currentCancellation(conversationId: string): CancelOperation | undefined {
    return this.currentOperation(CancelOperation, 'cancel', conversationId);
  }

  saveCancellation(operation: CancelOperation) {
    this.putOperation('cancel', operation, encode(CancelOperation, operation));
  }

  rewind(id: string): RewindOperation | undefined {
    return this.operation(RewindOperation, 'rewind', id);
  }

  /** Called inside the transaction that moves the session to the fork, so a receipt exists exactly when the move does. */
  saveRewind(operation: RewindOperation) {
    this.putOperation('rewind', operation, encode(RewindOperation, operation));
  }
}
