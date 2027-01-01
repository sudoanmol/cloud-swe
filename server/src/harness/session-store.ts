import {
  MessageMode,
  OperationId,
  PENDING_INPUTS_LIMIT,
  SessionTitle,
  RunId,
  SessionId,
  Timestamp,
  WorkspaceId,
} from '@cloud-swe/protocol';
import { EnvironmentName } from '@cloud-swe/protocol/environments';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';
import type { Place } from '../sandboxes/room.ts';
import { noUsage } from './store.ts';

/**
 * The Git worktree a subagent works in, made for it from its parent's clone. The paths are from the home folder.
 * `isGone` is set when a call found the folder missing, until the agent has read so.
 */
const Worktree = z.object({
  path: z.string(),
  clone: z.string(),
  branch: z.string(),
  isGone: z.boolean().optional(),
});

export type Worktree = z.infer<typeof Worktree>;

export const StoredSession = z.object({
  id: SessionId,
  // The conversation messages go to, `Session.activeConversationId`: a rewind makes another.
  conversationId: z.int(),
  // The time of the last rewind, which counts as activity; absent on a session never rewound.
  rewoundAt: Timestamp.optional(),
  // `after` is the newest entry when this sandbox replaced a deleted one: none up to there knew its files.
  workspace: z.object({ id: WorkspaceId, after: z.int().default(0) }),
  // Null for one that works in the home folder.
  worktree: Worktree.nullable(),
  environment: EnvironmentName.nullable(),
  // Those it had before. Its transcript may hold their values, which still belong in no trace and no search result.
  earlierEnvironments: z.array(EnvironmentName).default([]),
  title: z.string().nullable(),
  // Set with the provisional title, the first user message's first line: that message's operation ID, whose text a
  // model is asked to title. Null before that message, and from when a model's title or a rename replaces it for good.
  titleFrom: OperationId.nullable(),
  // `Session.settledAt`: set by settling, cleared by unsettling or a new message.
  settledAt: Timestamp.nullable(),
  createdAt: Timestamp,
});

export type StoredSession = z.infer<typeof StoredSession>;

// Whether its clone is there, only the sandbox can say. `start` is for a subagent with a sandbox of its own: the branch its clone is on, and the commit
// of its parent's it begins at.
export const StoredRepo = z.object({
  url: z.string(),
  path: z.string(),
  start: z.object({ branch: z.string(), commit: z.string() }).optional(),
});

export type StoredRepo = z.infer<typeof StoredRepo>;

/** A session's registered repositories, and the URL of the one that is its base. */
const StoredRepos = z.object({ baseUrl: z.string().nullable(), repos: z.array(StoredRepo).max(50) });

export type StoredRepos = z.infer<typeof StoredRepos>;

/** A skill as the model's list shows it. An unlisted one is loaded only when the person asks for it by name. */
const Skill = z.object({ name: z.string(), description: z.string(), listed: z.boolean() });

export type Skill = z.infer<typeof Skill>;

/** What a repository tells the agent: the `AGENTS.md` at its top, the deeper folders that have one, and its skills. */
const RepoGuidance = z.object({
  instructions: z.string().optional(),
  folders: z.array(z.string()),
  skills: z.array(Skill),
});

export type RepoGuidance = z.infer<typeof RepoGuidance>;

// By the repository's path.
const Guidance = z.record(z.string(), RepoGuidance);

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

export const CancelOperation = z.object({
  request: z.object({ operationId: OperationId, runId: RunId }),
  messageOperationIds: z.array(OperationId).min(1).max(PENDING_INPUTS_LIMIT),
  receipt: z.object({
    operationId: OperationId,
    sessionId: SessionId,
    conversationId: z.string(),
    runId: RunId,
    action: z.literal('cancel_run'),
    status: z.literal('accepted'),
    acceptedAt: Timestamp,
    // Their attachments are on the messages themselves.
    restoredMessages: z.array(z.object({ operationId: OperationId, mode: MessageMode, text: z.string() })),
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
type OperationKind = 'cancel' | 'rewind';
type Column = 'record' | 'repos' | 'guidance' | 'activity' | 'sandbox_sync' | 'pending_notice';

/** The role of a chat that another made, and that works in the sandbox of that one, its parent. */
export const SUBAGENT = 'subagent';

/** The role of a chat that another made, with a sandbox of its own. */
export const WORKER = 'worker';

/** The chat a sandbox was made for, given one that works in it. */
const OWNER = `(SELECT iif(role = '${SUBAGENT}', parent_session_id, id) FROM sessions WHERE id = ?)`;

// What is known of a sandbox is kept once, with the chat it was made for.
const OF_SANDBOX = new Set<Column>(['repos', 'guidance', 'sandbox_sync']);
const rowOf = (name: Column) => (OF_SANDBOX.has(name) ? OWNER : '?');
// What a list row is made from (sessions/list.ts).
const LISTED = new Set<Column>(['record', 'activity', 'repos']);

/** The session settled, keeping the first time on a repeat, or unsettled. */
const withSettled = (session: StoredSession, isSettled: boolean): StoredSession => ({
  ...session,
  settledAt: isSettled ? (session.settledAt ?? new Date().toISOString()) : null,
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
      .query<{ value: string | null }, [string]>(`SELECT ${name} AS value FROM sessions WHERE id = ${rowOf(name)}`)
      .get(this.id)?.value;
  }

  /** Writes to the session's row, or to that of its sandbox. One whose session was deleted meanwhile writes nothing. */
  private setColumn(name: Column, value: string | null) {
    this.db.sql.query(`UPDATE sessions SET ${name} = ? WHERE id = ${rowOf(name)}`).run(value, this.id);

    if (LISTED.has(name)) for (const id of OF_SANDBOX.has(name) ? this.sharing() : [this.id]) this.db.listChanged(id);
  }

  /** The chats that work in the session's sandbox, itself included. */
  private sharing(): string[] {
    return this.db.sql
      .query<{ id: string }, [string]>(
        `WITH owner AS (SELECT ${OWNER} AS id)
         SELECT id FROM sessions WHERE id = (SELECT id FROM owner)
           OR (role = '${SUBAGENT}' AND parent_session_id = (SELECT id FROM owner))`,
      )
      .all(this.id)
      .map(({ id }) => id);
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

  /**
   * Whether its sandbox may change anything on GitHub. That of a subagent's own may not: its commits go to the chat that
   * made it.
   */
  mayPush(): boolean {
    return this.db.sql.query(`SELECT 1 FROM sessions WHERE id = ${OWNER} AND push_allowed = 1`).get(this.id) !== null;
  }

  /** The sandbox the session works in. Undefined for one that worked in its parent's, once that chat is gone. */
  place(): Place | undefined {
    return (
      this.db.sql
        .query<Place, [string]>(
          `SELECT id AS sessionId, record ->> '$.workspace.id' AS workspaceId FROM sessions WHERE id = ${OWNER}`,
        )
        .get(this.id) ?? undefined
    );
  }

  /** The session's first write: from here on it exists, is listed, and has the repository it was created with. */
  createSession(session: z.input<typeof StoredSession>, repos: StoredRepos) {
    const activity = { preview: null, run: { kind: 'idle' }, openRequests: 0, updatedAt: session.createdAt };

    this.db.sql
      .query('INSERT INTO sessions (id, record, repos, home_repo, activity, usage_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        this.id,
        encode(StoredSession, session),
        encode(StoredRepos, repos),
        repos.baseUrl,
        encode(StoredActivity, activity),
        JSON.stringify(noUsage()),
      );
    this.db.listChanged(this.id);
  }

  saveSession(session: z.input<typeof StoredSession>) {
    this.setColumn('record', encode(StoredSession, session));
  }

  /** Removes the session and everything in the main database that belongs to it. */
  deleteSession() {
    this.db.sql.query('DELETE FROM sessions WHERE id = ?').run(this.id);
    this.db.listChanged(this.id);
  }

  /** Renames, settles or unsettles the session. */
  changeSession(change: { title?: string; settled?: boolean }) {
    this.transaction(() => {
      const saved = this.requireSession();
      // A rename ends the provisional title, so a model's title arriving later is dropped.
      const titled = change.title === undefined ? saved : { ...saved, title: change.title, titleFrom: null };
      this.saveSession(change.settled === undefined ? titled : withSettled(titled, change.settled));
    });
  }

  /**
   * Gives the session another environment, or none, and with it every chat that it made or that made it: some of them
   * work in one sandbox. Returns the chats.
   */
  changeEnvironment(environment: StoredSession['environment']): string[] {
    return this.transaction(() => {
      const ids = this.db.sql
        .query<{ id: string }, [string]>(
          `WITH first AS (SELECT coalesce(parent_session_id, id) AS id FROM sessions WHERE id = ?)
           SELECT id FROM sessions WHERE (SELECT id FROM first) IN (id, parent_session_id)`,
        )
        .all(this.id)
        .map(({ id }) => id);

      for (const id of ids) {
        const store = new SessionStore(this.db, id);
        const saved = store.requireSession();
        if (saved.environment === environment) continue;
        const earlier = new Set([...saved.earlierEnvironments, ...(saved.environment ? [saved.environment] : [])]);
        store.saveSession({ ...saved, environment, earlierEnvironments: [...earlier] });
      }

      return ids;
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

  repos(): StoredRepos {
    return decode(StoredRepos, this.column('repos') ?? '{"baseUrl":null,"repos":[]}');
  }

  /** Where the files of the chat's repositories are. A subagent's own worktree stands for the clone it was made from. */
  checkouts(): StoredRepo[] {
    const { worktree } = this.requireSession();

    return this.repos().repos.map((repo) =>
      repo.path === worktree?.clone ? { url: repo.url, path: worktree.path } : repo,
    );
  }

  saveRepos(repos: StoredRepos) {
    this.setColumn('repos', encode(StoredRepos, repos));
  }

  /** What each cloned repository tells the agent, by its path. One that wasn't looked at yet is missing. */
  guidance(): Record<string, RepoGuidance> {
    return decode(Guidance, this.column('guidance') ?? '{}');
  }

  saveGuidance(repo: string, guidance: RepoGuidance) {
    this.transaction(() => this.setColumn('guidance', encode(Guidance, { ...this.guidance(), [repo]: guidance })));
  }

  /** What the list row shows, as sessions/projection.ts last saved it. */
  activity(): StoredActivity {
    return decode(StoredActivity, this.column('activity') ?? 'null');
  }

  saveActivity(activity: z.input<typeof StoredActivity>) {
    this.setColumn('activity', encode(StoredActivity, activity));
  }

  /** Whether the harness may have work, also for a restarted server to go on with. */
  isAwake(): boolean {
    return this.db.sql.query('SELECT 1 FROM sessions WHERE id = ? AND awake').get(this.id) !== null;
  }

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

  /** A path from the home folder as the session's agent can use it. */
  fromHome(path: string): string {
    return this.requireSession().worktree ? `~/${path}` : path;
  }

  /** Queues a notice, beside any that waits. */
  addNotice(notice: string) {
    const waiting = this.column('pending_notice') ?? '';
    if (!waiting.includes(notice)) this.setColumn('pending_notice', waiting ? `${waiting}\n\n${notice}` : notice);
  }

  /** Takes the notice for the model's next request, set when the session's sandbox lost files or was replaced. */
  takeNotice(): string | null {
    const notice = this.column('pending_notice') ?? null;
    if (notice !== null) this.setColumn('pending_notice', null);

    return notice;
  }

  /**
   * What a new message does to the session: it wakes and unsettles it. The person's first one also
   * gives it `title` for now, and is the one a model titles. Only a message of the person's comes with a title.
   */
  messageAdmitted(operationId: string, title?: string) {
    const session = withSettled(this.requireSession(), false);
    const isFirst = title !== undefined && session.title === null;
    const titled = { title: title || null, titleFrom: OperationId.parse(operationId) };
    this.saveSession(isFirst ? { ...session, ...titled } : session);
    this.setAwake(true);
  }

  /**
   * Binds the session to its replacement sandbox and queues the notice, as one write. The model reads all of the old
   * output again: where a folded one said that the rest is, there is nothing now.
   */
  rebindWorkspace(workspaceId: StoredSession['workspace']['id'], notice: string) {
    this.transaction(() => {
      const session = this.requireSession();

      const { sql } = this.db;
      const newest = sql.query<{ id: number }, [string]>('SELECT max(id) AS id FROM entries WHERE session_id = ?');
      const after = newest.get(this.id)?.id ?? 0;
      this.saveSession({ ...session, workspace: { id: workspaceId, after } });
      this.setColumn('pending_notice', notice);
      sql.query('UPDATE entries SET folded_text = NULL WHERE session_id = ?').run(this.id);
      sql.query('UPDATE conversations SET folded_at = ? WHERE session_id = ?').run(after, this.id);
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

  /** Writes an operation, or its newer state: a rewrite keeps its place in the order. */
  private putOperation(kind: OperationKind, conversation: number, id: string, record: string) {
    this.db.sql
      .query(
        `INSERT INTO operations (session_id, id, kind, conversation_id, record) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, id) DO UPDATE SET record = excluded.record WHERE kind = excluded.kind`,
      )
      .run(this.id, id, kind, conversation, record);
  }

  /** What the operation ID names in this session besides a message, if anything. */
  operationKind(id: string): OperationKind | undefined {
    return this.db.sql
      .query<{ kind: OperationKind }, [string, string]>('SELECT kind FROM operations WHERE session_id = ? AND id = ?')
      .get(this.id, id)?.kind;
  }

  cancellation(id: string): CancelOperation | undefined {
    return this.operation(CancelOperation, 'cancel', id);
  }

  /** The conversation's newest cancellation. */
  currentCancellation(conversation: number): CancelOperation | undefined {
    return this.db.record(
      CancelOperation,
      `SELECT record FROM operations WHERE session_id = ? AND kind = 'cancel' AND conversation_id = ?
       ORDER BY seq DESC LIMIT 1`,
      this.id,
      conversation,
    );
  }

  saveCancellation(conversation: number, operation: CancelOperation) {
    this.putOperation('cancel', conversation, operation.request.operationId, encode(CancelOperation, operation));
  }

  rewind(id: string): RewindOperation | undefined {
    return this.operation(RewindOperation, 'rewind', id);
  }

  /** Called inside the transaction that moves the session to the fork, so a receipt exists exactly when the move does. */
  saveRewind(conversation: number, operation: RewindOperation) {
    this.putOperation('rewind', conversation, operation.request.operationId, encode(RewindOperation, operation));
  }
}
