import { OperationId } from '@cloud-swe/protocol';
import type { BackgroundCommand } from '@cloud-swe/protocol/background';
import type { z } from 'zod';

import { decode, type StateDb } from '../db/state.ts';
import type { Result } from '../lib/errors.ts';
import { cutText } from '../lib/text.ts';
import { type CallRef, messageText } from './entries.ts';
import type { Input, Inputs } from './inputs.ts';
import { type Delivered, type Ending, quoted, reportOf, type Said, Sender } from './said.ts';
import { SessionStore, SUBAGENT, WORKER, type Worktree } from './session-store.ts';
import type { RunModel, Transcript } from './store.ts';
import { through } from './tool-call.ts';
import type { ToolCallContext } from './tools.ts';

// Chats that work together: an agent gives a task to a subagent, which is a chat of its own, and gets a report when it
// is done; and chats send each other messages. All of it is rows in one database, so what is sent, what is owed and the
// run it belongs to change in the same write. `specs/Delegation.tla` checks the rules here.

/**
 * How many steps from a person's message agents may still send on their own. After it a person has to write. What a
 * chat is told of its own command is no step, however often it comes.
 */
export const MAX_HOPS = 100;

/** One chat among the others. */
export type Thread = {
  id: string;
  parent: string | null;
  role: string;
  /** Set while a task of its parent's has no report yet. */
  owesReport: boolean;
};

/** The role of a chat that a person made. */
const MAIN = 'main';

/**
 * How many subagents of a chat may be at work in its sandbox at once. They share its 4 CPUs and 8 GB, which is enough for
 * reading and small changes, and not for several heavy builds.
 */
const MOST_SUBAGENTS = 4;

// How much of a command is shown where only its name matters.
const COMMAND_CHARS = 200;

export type Delivery = {
  id: number;
  operationId: z.infer<typeof OperationId>;
  mode: 'steer' | 'followUp';
  hops: number;
  said: Said;
  /** Set while a call of the chat still waits for it, which takes it instead. */
  isAwaited: boolean;
};

/** What a subagent is made with. */
export type NewTask = {
  operationId: z.infer<typeof OperationId>;
  title: string;
  /** Whether it gets a sandbox of its own, rather than its parent's. */
  hasOwnSandbox: boolean;
  /** Whether it gets a Git worktree of its own in its parent's sandbox. */
  hasWorktree: boolean;
  text: string;
  /** Asked only for a new one. Throws when the call may not have it. */
  model: () => RunModel;
  /** The call that waits for the report. Without one the report comes as a message. */
  call: CallRef | null;
  /** The call that makes it. Its signal is aborted when nobody waits for the subagent any more. */
  asking: ToolCallContext;
};

/**
 * A subagent, and in words for its parent: why it works in a worktree when it was to have a sandbox of its own, and what
 * it doesn't have because that isn't committed.
 */
export type Delegated = { id: string; instead?: string; leftOut?: string };

/** What the rest of the server does for chats that work together (sessions/registry.ts). */
export type Threads = {
  /** Makes a subagent of `parent` with its task, or finds the one the operation ID already made. */
  delegate: (parent: string, task: NewTask) => Promise<Result<Delegated>>;
  /** Something is on its way to a chat. */
  arrived: (id: string) => void;
  /** Stops a chat's subagent. Part of the caller's write, but for the runs, which end a moment later. */
  stop: (id: string) => void;
  /** Every value that nothing read from a chat may show. */
  secrets: (id: string) => string[];
};

type Host = { store: SessionStore; inputs: Inputs; transcript: Transcript };

const COLUMNS = 'id, parent_session_id AS parent, role, owes_report AS owes';

type ThreadRow = Omit<Thread, 'owesReport'> & { owes: number };

const threadOf = ({ owes, ...row }: ThreadRow): Thread => ({ ...row, owesReport: owes === 1 });

export function thread(db: StateDb, id: string): Thread | undefined {
  const row = db.sql.query<ThreadRow, [string]>(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`).get(id);

  return row ? threadOf(row) : undefined;
}

/** A chat's own subagents, oldest first. */
export const subagents = (db: StateDb, id: string): Thread[] =>
  db.sql
    .query<ThreadRow, [string]>(
      `SELECT ${COLUMNS} FROM sessions WHERE parent_session_id = ? ORDER BY record ->> 'createdAt', id`,
    )
    .all(id)
    .map(threadOf);

/** What a chat last sent one of its subagents, its task or a message. */
export const lastAsked = (db: StateDb, parent: string, id: string): string =>
  db.sql
    .query<{ text: string }, [string, string]>(
      `SELECT text FROM thread_deliveries WHERE from_session_id = ? AND to_session_id = ? AND kind IN ('task', 'message')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(parent, id)?.text ?? '';

/** The chats that work in the sandbox made for `id`: that one and the subagents that share it. */
export const sharing = (db: StateDb, id: string): string[] => [
  id,
  ...subagents(db, id).flatMap((child) => (child.role === SUBAGENT ? [child.id] : [])),
];

/**
 * The chats to delete for good: archived at `cutoff` or before, and with no subagent in their sandbox that was used since
 * and isn't archived.
 */
export const expired = (db: StateDb, cutoff: string): string[] =>
  db.sql
    .query<{ id: string }, [string]>(
      `SELECT id FROM sessions WHERE archived_at <= ?1 AND NOT EXISTS
         (SELECT 1 FROM sessions AS child WHERE child.parent_session_id = sessions.id AND child.role = '${SUBAGENT}'
            AND child.archived_at IS NULL AND child.updated_at > ?1)
       ORDER BY archived_at`,
    )
    .all(cutoff)
    .map(({ id }) => id);

/**
 * The chats an agent may see: its parent, its subagents, and every chat on the repository its person picked. This is the
 * only place that decides it, for what it lists, reads and writes to. The repository is the one picked when the chat was
 * made, because an agent can change every other one itself.
 */
const VISIBLE = `WITH me AS (SELECT parent_session_id, home_repo FROM sessions WHERE id = $me)
  SELECT sessions.id FROM sessions, me
  WHERE sessions.id <> $me AND (
    sessions.parent_session_id = $me
    OR sessions.id = me.parent_session_id
    OR sessions.home_repo = me.home_repo
  )`;

export const sees = (db: StateDb, me: string, id: string): boolean =>
  db.sql.query<{ id: string }, Record<string, string>>(`${VISIBLE} AND sessions.id = $id`).get({ me, id }) !== null;

/** Whether another chat's agent made it. One that is only being made is a person's: a subagent's row comes first. */
export const isSubagent = ({ db, id }: Pick<SessionStore, 'db' | 'id'>): boolean =>
  (thread(db, id)?.role ?? MAIN) !== MAIN;

/**
 * Whether an agent may write to a chat it sees. A subagent may only to its parent: any other could do for it what it may
 * not do itself, such as push.
 */
export const writesTo = (db: StateDb, me: string, id: string): boolean =>
  !isSubagent({ db, id: me }) || thread(db, me)?.parent === id;

/** The newest chats an agent may see that aren't archived. */
export const visible = (db: StateDb, me: string, limit: number): string[] =>
  db.sql
    .query<{ id: string }, Record<string, string | number>>(
      `${VISIBLE} AND sessions.archived_at IS NULL ORDER BY sessions.updated_at DESC, sessions.id LIMIT $limit`,
    )
    .all({ me, limit })
    .map(({ id }) => id);

/**
 * How many steps a chat's agent is from the last message of a person: what the messages since then say, and the reports
 * its calls waited for. It never goes down before the next one, or two agents could go on for ever. What the server
 * tells of a command is never a new beginning.
 */
function hopsOf(db: StateDb, id: string): number {
  const row = db.sql
    .query<{ hops: number }, Record<string, string>>(
      `WITH spoke (entry) AS (
         SELECT coalesce(max(placed_entry_id), 0) FROM inputs WHERE session_id = $id AND hop_count = 0
           AND sender_json ->> '$.from.kind' <> 'command'
       )
       SELECT max(
         coalesce((SELECT max(hop_count) FROM inputs, spoke WHERE session_id = $id AND placed_entry_id > entry), 0),
         coalesce((SELECT max(hop_count) FROM thread_deliveries, spoke
                   WHERE to_session_id = $id AND call_entry_id > entry AND kind = 'report'), 0)
       ) AS hops`,
    )
    .get({ id });

  return row?.hops ?? 0;
}

type Outgoing = {
  operationId: z.infer<typeof OperationId>;
  from: string;
  to: string;
  mode: Delivery['mode'];
  said: Delivered;
  call: CallRef | null;
  /** How far it is from a person's message, when that is not a step more than its sender. */
  hops?: number;
  /** Whether it waits for the sender's commits before it goes out (`release`). */
  isHeld?: boolean;
};

function write(
  db: StateDb,
  { operationId, from, to, mode, said, call, hops = hopsOf(db, from) + 1, isHeld = false }: Outgoing,
) {
  const sender = Sender.parse(said);

  db.sql
    .query(
      `INSERT INTO thread_deliveries
         (operation_id, from_session_id, to_session_id, kind, mode, hop_count, sender_json, text, call_entry_id, call_id,
          command_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      operationId,
      from,
      to,
      sender.from.kind,
      mode,
      hops,
      JSON.stringify(sender),
      said.text,
      call?.entryId ?? null,
      call?.callId ?? null,
      sender.from.kind === 'command' ? sender.from.command.id : null,
      isHeld ? 'held' : 'pending',
      new Date().toISOString(),
    );
}

/** Why an agent may send nothing now, if it may not. */
export function silenced({ store, inputs }: Pick<Host, 'store' | 'inputs'>): string | undefined {
  const { conversationId } = store.requireSession();
  const cancellation = store.currentCancellation(conversationId);
  const covered = cancellation?.state === 'prepared' ? cancellation.messageOperationIds : [];

  // Its call can still be going on for a moment, and what it sends would start again what the person stopped.
  if (inputs.running(conversationId).some(({ operationId }) => covered.includes(operationId)))
    return 'The user stopped this run';

  if (hopsOf(store.db, store.id) >= MAX_HOPS)
    return `Agents have gone on among themselves for ${MAX_HOPS} steps. Stop here and tell the user where things stand: once they write, you can go on.`;

  return undefined;
}

/** Throws when no other subagent may start to work in a chat's sandbox. */
export function allowSubagent(db: StateDb, parent: string) {
  const working = subagents(db, parent).filter(({ role, owesReport }) => role === SUBAGENT && owesReport);

  if (working.length >= MOST_SUBAGENTS)
    throw new Error(
      `${MOST_SUBAGENTS} subagents are at work in your sandbox already. Wait for a report, or stop one first`,
    );
}

/** Whether a call that runs again has sent its message already. */
export const isSent = (db: StateDb, operationId: string): boolean =>
  db.sql.query('SELECT 1 FROM thread_deliveries WHERE operation_id = ?').get(operationId) !== null;

/** Puts a task or a message on its way, once per operation ID. A subagent owes its parent a report for either. */
export function send(db: StateDb, message: Outgoing) {
  db.transaction(() => {
    if (isSent(db, message.operationId)) return;
    write(db, message);
    db.sql
      .query('UPDATE sessions SET owes_report = 1 WHERE id = ? AND parent_session_id = ?')
      .run(message.to, message.from);
  });
}

type SaidRow = { sender_json: string; text: string };

type DeliveryRow = Pick<Delivery, 'id' | 'mode' | 'hops'> & SaidRow & { operation_id: string; awaited: number };

const saidOf = ({ sender_json, text }: SaidRow): Said => ({ ...decode(Sender, sender_json), text });

// The result of the call that waited for a report, or that reads a command's output.
const RESULT = `SELECT 1 FROM entries WHERE entries.session_id = to_session_id AND entries.kind = 'tool_result'
  AND entries.assistant_entry_id = call_entry_id AND entries.tool_call_id = call_id`;

// A report that the call which waited for it gave to the agent.
const HANDED_OVER = `kind = 'report' AND EXISTS (${RESULT} AND NOT entries.content_json ->> 'isError')`;

/** What is on its way to a chat, oldest first. What a call waited for and has in its result has arrived with that. */
export function arriving(db: StateDb, to: string): Delivery[] {
  return db.transaction(() => {
    db.sql
      .query(
        `UPDATE thread_deliveries SET status = 'delivered'
         WHERE to_session_id = ? AND status = 'pending' AND ${HANDED_OVER}`,
      )
      .run(to);

    return db.sql
      .query<DeliveryRow, [string]>(
        `SELECT id, operation_id, mode, hop_count AS hops, sender_json, text,
           kind IN ('report', 'command') AND call_id IS NOT NULL AND NOT EXISTS (${RESULT}) AS awaited
         FROM thread_deliveries WHERE to_session_id = ? AND status = 'pending' ORDER BY id`,
      )
      .all(to)
      .map((row) => ({
        id: row.id,
        operationId: OperationId.parse(row.operation_id),
        mode: row.mode,
        hops: row.hops,
        said: saidOf(row),
        isAwaited: row.awaited === 1,
      }));
  });
}

/**
 * Whether what a subagent was last given to do came from its parent at `since` or later: the first message after the last
 * report that its parent has read, and after the last stop (`closeTask`).
 */
export const isTaskedSince = (db: StateDb, { id, parent }: Thread, since: string): boolean =>
  db.sql
    .query(
      `SELECT 1 WHERE (
         SELECT min(created_at) FROM thread_deliveries WHERE from_session_id = ?1 AND to_session_id = ?2 AND status <> 'dropped' AND id > (
           SELECT coalesce(max(id), 0) FROM thread_deliveries WHERE from_session_id = ?2 AND to_session_id = ?1
             AND kind = 'report' AND (status NOT IN ('held', 'pending') OR ${HANDED_OVER})
         )
       ) >= ?3`,
    )
    .get(parent, id, since) !== null;

/** Drops the messages on their way to a chat that is being archived. */
export const dropMessages = (db: StateDb, id: string) =>
  db.sql
    .query(
      `UPDATE thread_deliveries SET status = 'dropped'
       WHERE to_session_id = ? AND status = 'pending' AND kind = 'message'`,
    )
    .run(id);

/** Marks a delivery as arrived, in the write that takes it in. False when it had, or when a stop took it back. */
export const take = (db: StateDb, { id }: Delivery): boolean =>
  db.sql.query("UPDATE thread_deliveries SET status = 'delivered' WHERE id = ? AND status = 'pending'").run(id)
    .changes === 1;

/**
 * The first report of a subagent, which the call that made it may wait for. `held` while it waits for the subagent's
 * commits.
 */
export function firstReport(db: StateDb, child: string): Said | 'held' | undefined {
  const row = db.sql
    .query<SaidRow & { status: string }, [string]>(
      "SELECT sender_json, text, status FROM thread_deliveries WHERE from_session_id = ? AND kind = 'report' ORDER BY id LIMIT 1",
    )
    .get(child);

  if (row?.status === 'held') return 'held';

  return row ? saidOf(row) : undefined;
}

/** The reports for a chat that wait for the commits of the subagents they are from, oldest first. */
export const heldReports = (db: StateDb, to: string): { id: number; from: string }[] =>
  db.sql
    .query<{ id: number; from: string }, [string]>(
      `SELECT id, from_session_id AS "from" FROM thread_deliveries WHERE to_session_id = ? AND status = 'held' ORDER BY id`,
    )
    .all(to);

/** Whether a report still waits: a stop may have taken it back. */
export const isHeld = (db: StateDb, id: number): boolean =>
  db.sql.query("SELECT 1 FROM thread_deliveries WHERE id = ? AND status = 'held'").get(id) !== null;

/** Sends a held report on its way, with what became of the commits. Nothing when a stop has taken it back. */
export const release = (db: StateDb, id: number, commits: string) =>
  db.sql
    .query(
      `UPDATE thread_deliveries SET status = 'pending',
         sender_json = json_set(sender_json, '$.after', coalesce(sender_json ->> '$.after', '') || ?)
       WHERE id = ? AND status = 'held'`,
    )
    .run(commits, id);

/** How it stands with the call that waits for a subagent's first report: `open`, let go by `letGo`, or ended by a stop. */
export function waitOf(db: StateDb, child: string): 'open' | 'let go' | 'stopped' {
  const task = db.sql
    .query<{ status: string; call_id: string | null }, [string]>(
      "SELECT status, call_id FROM thread_deliveries WHERE to_session_id = ? AND kind = 'task' ORDER BY id LIMIT 1",
    )
    .get(child);

  if (!task || task.status === 'dropped') return 'stopped';

  return task.call_id === null ? 'let go' : 'open';
}

/** The call that waits for a subagent's report returns without it, so the report comes as a message. */
export const letGo = (db: StateDb, child: string) =>
  db.sql
    .query(
      `UPDATE thread_deliveries SET call_entry_id = NULL, call_id = NULL
       WHERE (to_session_id = ?1 AND kind = 'task') OR (from_session_id = ?1 AND kind = 'report')`,
    )
    .run(child);

/** The call that waits for a subagent's first report, until there is one. */
function awaitingCall(db: StateDb, child: string): CallRef | null {
  if (firstReport(db, child) !== undefined) return null;

  return (
    db.sql
      .query<CallRef, [string]>(
        `SELECT call_entry_id AS entryId, call_id AS callId FROM thread_deliveries
         WHERE to_session_id = ? AND kind = 'task' AND call_id IS NOT NULL ORDER BY id LIMIT 1`,
      )
      .get(child) ?? null
  );
}

/**
 * Names the commands a subagent leaves running in its parent's sandbox, for the parent, who can read and stop them.
 * Empty when there are none.
 */
function leftRunning(db: StateDb, { id, role }: Thread): string {
  if (role !== SUBAGENT) return '';

  const commands = db.sql
    .query<{ id: string; command: string }, [string]>(
      `SELECT id, record ->> 'command' AS command FROM background_commands
       WHERE session_id = ? AND record ->> '$.record.kind' NOT IN ('exited', 'lost')
         AND record ->> '$.record.stoppedBy' IS NULL
       ORDER BY record ->> 'startedAt'`,
    )
    .all(id)
    .map((row) => `${row.id}: ${JSON.stringify(cutText(row.command, COMMAND_CHARS))}`);

  return commands.length > 0
    ? `\n\nIt may have left these running in your sandbox. Read one with ${through('bash_output', { id: '…' })}, and stop what nobody needs with ${through('bash_stop', { id: '…' })}:\n${quoted(commands.join('\n'))}`
    : '';
}

/** The worktree a subagent works in. */
export const worktreeOf = (db: StateDb, id: string) => new SessionStore(db, id).requireSession().worktree;

/** How the work in a subagent's worktree gets into its parent's checkout, also what came since the last time. */
export function takeFrom(worktree: Worktree | null): string {
  if (!worktree) return '';
  const { path, clone, branch } = worktree;

  return `\n\nIts commits are on the branch \`${branch}\`, from its worktree \`~/${path}\`. This takes them: \`cd ~/${clone} && git merge ${branch}\`. If changes of yours are in the way, commit them first: a stash is shared with every worktree. What it didn't commit is only in that folder. When you no longer need the subagent, remove both: \`cd ~/${clone} && git worktree remove ~/${path} && git branch -d ${branch}\`. Git refuses while something there isn't committed or merged: look at it first.`;
}

/** How its parent gets the work of a subagent that was stopped and sends no report. */
export const workOf = (db: StateDb, { id, role }: Thread): string =>
  role === WORKER
    ? `\n\nWhat subagent ${id} committed stays in its own sandbox, and comes to your clone with its next report. A message to it gets you one: ${through('thread_send', { session: id, message: '…' })}.`
    : takeFrom(worktreeOf(db, id));

/** What a subagent that stopped leaves its parent to take over. */
export const leftBehind = (db: StateDb, child: Thread) => workOf(db, child) + leftRunning(db, child);

/** How a subagent's last run ended. */
function endingOf(run: Input | undefined): Ending {
  if (run?.status === 'failed') return { state: 'failed', reason: run.error?.message ?? 'unknown reason' };

  return { state: run?.status === 'cancelled' ? 'cancelled' : 'completed' };
}

/**
 * Reports to the parent when a subagent's task has ended, and returns the parent then. Part of the write that ends a run.
 * Not while another run is sure to come: for the next message, or for a command that is to wake it. The report of one
 * with a sandbox of its own is held until its commits were brought. `ending` says how it ended when that is not how its
 * last run did.
 */
export function taskEnded(host: Host, ending?: Ending): string | undefined {
  const { store, inputs, transcript } = host;
  const { db, id } = store;
  const { conversationId } = store.requireSession();
  const child = thread(db, id);

  if (!child?.parent || !child.owesReport || inputs.running(conversationId).length > 0) return undefined;
  if (arriving(db, id).length > 0 || waitsFor(db, id)) return undefined;

  const last = transcript.newest(conversationId, 'assistant');
  const answer = last?.kind === 'assistant' ? messageText(last.message.content).trim() : '';

  const isHeld = child.role === WORKER;
  const left = isHeld ? '' : leftBehind(db, child);

  write(db, {
    operationId: OperationId.parse(crypto.randomUUID()),
    from: id,
    to: child.parent,
    mode: 'steer',
    said: reportOf(db, id, ending ?? endingOf(inputs.lastPlaced(conversationId)), answer, left),
    call: awaitingCall(db, id),
    isHeld,
  });
  db.sql.query('UPDATE sessions SET owes_report = 0 WHERE id = ?').run(id);

  return child.parent;
}

/** What starts a chat's next run by itself: a subagent's report, or a command that is to wake it. */
export function waitsFor(db: StateDb, id: string): 'subagents' | 'command' | undefined {
  if (subagents(db, id).some(({ owesReport }) => owesReport)) return 'subagents';

  const isOwed = db.sql
    .query("SELECT 1 FROM background_commands WHERE session_id = ? AND record ->> 'wakeAt' IS NOT NULL")
    .get(id);

  if (isOwed) return 'command';

  // The moment between the end of either and the run it starts.
  const row = db.sql
    .query<{ kind: 'report' | 'command' }, [string]>(
      `SELECT kind FROM thread_deliveries
       WHERE to_session_id = ? AND status IN ('held', 'pending') AND kind IN ('report', 'command') AND NOT (${HANDED_OVER})
       LIMIT 1`,
    )
    .get(id);

  if (!row) return undefined;

  return row.kind === 'report' ? 'subagents' : 'command';
}

/** How often a chat was told of a command, also when that never arrived. */
export const timesTold = (db: StateDb, id: string, command: string): number =>
  db.sql
    .query<{ times: number }, [string, string]>(
      'SELECT count(*) AS times FROM thread_deliveries WHERE to_session_id = ? AND command_id = ?',
    )
    .get(id, command)?.times ?? 0;

/** Has a chat told of a command, in place of what is on its way about it. A call that reads the command comes first. */
export function wake(
  db: StateDb,
  id: string,
  command: BackgroundCommand,
  { words, call }: { words: Omit<Said, 'from'>; call: CallRef | null },
) {
  db.transaction(() => {
    unwake(db, id, command.id);
    const operationId = OperationId.parse(crypto.randomUUID());
    write(db, {
      operationId,
      from: id,
      to: id,
      mode: 'steer',
      said: { from: { kind: 'command', command }, ...words },
      call,
      hops: hopsOf(db, id),
    });
  });
}

/** Takes back what a chat has not read yet about a command: on its way, or waiting in its queue. Returns whether there was something. */
export const unwake = (db: StateDb, id: string, command: string): boolean =>
  db.transaction(() => {
    const dropped = db.sql
      .query(
        `UPDATE thread_deliveries SET status = 'dropped'
         WHERE to_session_id = ? AND command_id = ? AND status = 'pending'`,
      )
      .run(id, command);

    const withdrawn = db.sql
      .query(
        `UPDATE inputs SET status = 'cancelled'
         WHERE session_id = ? AND status = 'queued' AND sender_json ->> '$.from.command.id' = ?`,
      )
      .run(id, command);

    return dropped.changes + withdrawn.changes > 0;
  });

/** A call reads the command, and tells the agent of its end itself: what is on its way waits for the call's result. */
export const awaitWake = (db: StateDb, id: string, command: string, { entryId, callId }: CallRef) =>
  db.sql
    .query(
      `UPDATE thread_deliveries SET call_entry_id = ?, call_id = ?
       WHERE to_session_id = ? AND command_id = ? AND status = 'pending'`,
    )
    .run(entryId, callId, id, command);

/**
 * Puts a new chat under the one whose agent made it. It sees the chats its parent sees. It works in its parent's sandbox,
 * or with the role `WORKER` in one of its own, from which it can't push.
 */
export function adopt(db: StateDb, id: string, parent: string, role: typeof SUBAGENT | typeof WORKER) {
  db.sql
    .query(
      `UPDATE sessions SET parent_session_id = up.id, role = ?3, push_allowed = ?3 <> '${WORKER}', home_repo = up.home_repo,
         record = iif(?3 = '${SUBAGENT}', json_set(sessions.record, '$.workspace', json(up.workspace)), sessions.record)
       FROM (SELECT id, home_repo, record -> '$.workspace' AS workspace FROM sessions WHERE id = ?2) AS up
       WHERE sessions.id = ?1`,
    )
    .run(id, parent, role);
}

/**
 * Ends what is between a subagent and its parent: it owes nothing, and nothing on its way from one to the other arrives.
 * A call that waited has its answer with that, so the report of a later task is a message. Returns whether there was
 * something to end.
 */
export function closeTask(db: StateDb, { id, parent }: Thread): boolean {
  return db.transaction(() => {
    const owed = db.sql.query('UPDATE sessions SET owes_report = 0 WHERE id = ? AND owes_report = 1').run(id);

    const dropped = db.sql
      .query(
        `UPDATE thread_deliveries SET status = 'dropped' WHERE status IN ('held', 'pending')
           AND ((from_session_id = ?2 AND to_session_id = ?1) OR (from_session_id = ?1 AND to_session_id = ?2))`,
      )
      .run(id, parent);

    // What it had been given is over too, so its next task begins with the next message (`isTaskedSince`).
    db.sql
      .query(
        `UPDATE thread_deliveries SET status = 'dropped', call_entry_id = NULL, call_id = NULL
         WHERE from_session_id = ? AND to_session_id = ?`,
      )
      .run(parent, id);

    return owed.changes + dropped.changes > 0;
  });
}
