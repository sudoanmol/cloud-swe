import { OperationId } from '@cloud-swe/protocol';
import type { BackgroundCommand } from '@cloud-swe/protocol/background';
import type { z } from 'zod';

import { decode, type StateDb } from '../db/state.ts';
import type { Result } from '../lib/errors.ts';
import type { Place } from '../sandboxes/room.ts';
import { answers, type CallRef, messageText } from './entries.ts';
import type { Input, Inputs } from './inputs.ts';
import { type Delivered, type Ending, reportOf, type Said, Sender } from './said.ts';
import type { SessionStore } from './session-store.ts';
import type { RunModel, Transcript } from './store.ts';

// Chats that work together: an agent gives a task to a subagent, which is a chat of its own, and gets a report when it
// is done; and chats send each other messages. All of it is rows in one database, so what is sent, what is owed and the
// run it belongs to change in the same write. `specs/Delegation.tla` checks the rules here.

/**
 * How many steps from a person's message agents may still send on their own. After it a person has to write. What a
 * chat is told of its own command is no step, however often it comes, but a reminder that one still runs is.
 */
export const MAX_HOPS = 20;

/** One chat among the others. */
export type Thread = {
  id: string;
  parent: string | null;
  role: string;
  depth: number;
  /** Set while a task of its parent's has no report yet. */
  owesReport: boolean;
};

/**
 * The role of a subagent that has no sandbox of its own: it only reads, in its parent's. Its tools can change nothing
 * there (tools/registry.ts).
 */
export const SCOUT = 'scout';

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
  /** Whether it only reads, in its parent's sandbox. */
  isScout: boolean;
  text: string;
  /** Asked only for a new one. Throws when the call may not have it. */
  model: () => RunModel;
  /** The call that waits for the report. Without one the report comes as a message. */
  call: CallRef | null;
  /** Aborted when nobody waits for the subagent to be made any more. */
  signal: AbortSignal;
};

/** A subagent, and whether its parent has changes it doesn't get, because they aren't committed. */
export type Delegated = { id: string; isPartial: boolean };

/** What the rest of the server does for chats that work together (sessions/registry.ts). */
export type Threads = {
  /** Makes a subagent of `parent` with its task, or finds the one the operation ID already made. */
  delegate: (parent: string, task: NewTask) => Promise<Result<Delegated>>;
  /** Something is on its way to a chat. */
  arrived: (id: string) => void;
  /** Stops a chat's subagent, and its own. Part of the caller's write, but for the runs, which end a moment later. */
  stop: (id: string) => void;
  /** Gives a chat's sandbox the keys that are due, if it is awake. */
  resync: (id: string) => Promise<void>;
  /** Every value that nothing read from a chat may show. */
  secrets: (id: string) => string[];
};

type Host = { store: SessionStore; inputs: Inputs; transcript: Transcript };

const COLUMNS = 'id, parent_session_id AS parent, role, depth, owes_report AS owes';

type ThreadRow = Omit<Thread, 'owesReport'> & { owes: number };

const threadOf = ({ owes, ...row }: ThreadRow): Thread => ({ ...row, owesReport: owes === 1 });

export function thread(db: StateDb, id: string): Thread | undefined {
  const row = db.sql.query<ThreadRow, [string]>(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`).get(id);

  return row ? threadOf(row) : undefined;
}

export const isScout = ({ db, id }: SessionStore): boolean => thread(db, id)?.role === SCOUT;

/** The sandbox a chat works in, which is its parent's for a scout. Undefined for one whose parent is gone. */
export const sandboxOf = ({ db, id }: SessionStore): Place | undefined =>
  db.sql
    .query<Place, [string, string]>(
      `SELECT its.id AS sessionId, its.record ->> '$.workspace.id' AS workspaceId FROM sessions
       JOIN sessions AS its ON its.id = iif(sessions.role = ?, sessions.parent_session_id, sessions.id)
       WHERE sessions.id = ?`,
    )
    .get(SCOUT, id) ?? undefined;

/** A chat's own subagents, or those it made since a time, oldest first. */
export const subagents = (db: StateDb, id: string, since = ''): Thread[] =>
  db.sql
    .query<ThreadRow, [string, string]>(
      `SELECT ${COLUMNS} FROM sessions WHERE parent_session_id = ? AND record ->> 'createdAt' >= ?
       ORDER BY record ->> 'createdAt', id`,
    )
    .all(id, since)
    .map(threadOf);

/**
 * The chats an agent may see: its parent, its subagents and theirs, and every chat on the repository its person picked.
 * This is the only place that decides it, for what it lists, reads and writes to. The repository is the one picked when
 * the chat was made, because an agent can change every other one itself.
 */
const VISIBLE = `WITH RECURSIVE below (id) AS (
    SELECT id FROM sessions WHERE parent_session_id = $me
    UNION SELECT sessions.id FROM sessions JOIN below ON sessions.parent_session_id = below.id
  ), me AS (SELECT parent_session_id, home_repo FROM sessions WHERE id = $me)
  SELECT sessions.id FROM sessions, me
  WHERE sessions.id <> $me AND (
    sessions.id IN (SELECT id FROM below)
    OR sessions.id = me.parent_session_id
    OR sessions.home_repo = me.home_repo
  )`;

export const sees = (db: StateDb, me: string, id: string): boolean =>
  db.sql.query<{ id: string }, Record<string, string>>(`${VISIBLE} AND sessions.id = $id`).get({ me, id }) !== null;

/** Whether a chat is a subagent of another, or of one of its subagents. */
export function isBelow(db: StateDb, id: string, above: string): boolean {
  for (let up = thread(db, id)?.parent; up; up = thread(db, up)?.parent) if (up === above) return true;

  return false;
}

/**
 * Whether an agent may write to a chat it sees. A subagent may only to its parent and to its own subagents: any other
 * could do for it what it may not do itself, such as push.
 */
export function writesTo(db: StateDb, me: string, id: string): boolean {
  const { depth = 0, parent } = thread(db, me) ?? {};

  return depth === 0 || parent === id || isBelow(db, id, me);
}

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
};

function write(db: StateDb, { operationId, from, to, mode, said, call, hops = hopsOf(db, from) + 1 }: Outgoing) {
  const sender = Sender.parse(said);

  db.sql
    .query(
      `INSERT INTO thread_deliveries
         (operation_id, from_session_id, to_session_id, kind, mode, hop_count, sender_json, text, call_entry_id, call_id,
          command_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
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

/** Puts a task or a message on its way, once per operation ID. A subagent owes its parent a report for either. */
export function send(db: StateDb, message: Outgoing) {
  db.transaction(() => {
    const isSent = db.sql.query('SELECT 1 FROM thread_deliveries WHERE operation_id = ?').get(message.operationId);

    if (isSent) return;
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
  AND entries.assistant_entry_id = call_entry_id AND ${answers('call_id')}`;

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

/** Drops what agents have on its way to a chat that is being archived. Returns whether there was something. */
export const dropMessages = (db: StateDb, id: string): boolean =>
  db.sql
    .query(
      `UPDATE thread_deliveries SET status = 'dropped'
       WHERE to_session_id = ? AND status = 'pending' AND kind IN ('task', 'message')`,
    )
    .run(id).changes > 0;

/** Marks a delivery as arrived, in the write that takes it in. False when it had, or when a stop took it back. */
export const take = (db: StateDb, { id }: Delivery): boolean =>
  db.sql.query("UPDATE thread_deliveries SET status = 'delivered' WHERE id = ? AND status = 'pending'").run(id)
    .changes === 1;

/** The first report of a subagent, which the call that made it may wait for. */
export function firstReport(db: StateDb, child: string): Said | undefined {
  const row = db.sql
    .query<SaidRow, [string]>(
      "SELECT sender_json, text FROM thread_deliveries WHERE from_session_id = ? AND kind = 'report' ORDER BY id LIMIT 1",
    )
    .get(child);

  return row ? saidOf(row) : undefined;
}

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

/** How a subagent's last run ended. */
function endingOf(run: Input | undefined): Ending {
  if (run?.status === 'failed') return { state: 'failed', reason: run.error?.message ?? 'unknown reason' };

  return { state: run?.status === 'cancelled' ? 'cancelled' : 'completed' };
}

/** A call that waited for a report ended without it, so the report comes as a message. */
export const disown = (db: StateDb, { entryId, callId }: CallRef) =>
  db.sql
    .query('UPDATE thread_deliveries SET call_entry_id = NULL, call_id = NULL WHERE call_entry_id = ? AND call_id = ?')
    .run(entryId, callId);

/**
 * Reports to the parent when a subagent's task has ended, and returns the parent then. Part of the write that ends a run.
 * Not while another run is sure to come: for the next message, for a command that is to wake it, or because a subagent
 * of its own still owes a report. `ending` says how it ended when that is not how its last run did.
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

  write(db, {
    operationId: OperationId.parse(crypto.randomUUID()),
    from: id,
    to: child.parent,
    mode: 'steer',
    said: reportOf(db, id, ending ?? endingOf(inputs.lastPlaced(conversationId)), answer),
    call: awaitingCall(db, id),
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
       WHERE to_session_id = ? AND status = 'pending' AND kind IN ('report', 'command') AND NOT (${HANDED_OVER})
       LIMIT 1`,
    )
    .get(id);

  if (!row) return undefined;

  return row.kind === 'report' ? 'subagents' : 'command';
}

/**
 * How far from a person's message a chat is told of a command: as far as the chat itself, or a step further for a
 * reminder. One that couldn't be delivered yet counts as well, or a chat without a model would be reminded for ever.
 */
export function wakeHops(db: StateDb, id: string, command?: string): number {
  const hops = hopsOf(db, id);

  if (command === undefined) return hops;

  const undelivered = db.sql
    .query<{ hops: number }, [string, string]>(
      `SELECT hop_count AS hops FROM thread_deliveries
       WHERE to_session_id = ? AND command_id = ? AND status = 'pending'`,
    )
    .get(id, command);

  return Math.max(hops, undelivered?.hops ?? 0) + 1;
}

/** Has a chat told of a command, in place of what is on its way about it. A call that reads the command comes first. */
export function wake(
  db: StateDb,
  id: string,
  command: BackgroundCommand,
  { words, hops, call }: { words: Omit<Said, 'from'>; hops: number; call: CallRef | null },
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
      hops,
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

/** Puts a new chat under the one whose agent made it. It sees the chats its parent sees, and can't push. */
export function adopt(db: StateDb, id: string, parent: string, role: string) {
  db.sql
    .query(
      `UPDATE sessions SET parent_session_id = up.id, role = ?3, depth = up.depth + 1, push_allowed = 0,
         home_repo = up.home_repo
       FROM (SELECT id, depth, home_repo FROM sessions WHERE id = ?2) AS up WHERE sessions.id = ?1`,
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
        `UPDATE thread_deliveries SET status = 'dropped' WHERE status = 'pending'
           AND ((from_session_id = ?2 AND to_session_id = ?1) OR (from_session_id = ?1 AND to_session_id = ?2))`,
      )
      .run(id, parent);

    db.sql
      .query(
        "UPDATE thread_deliveries SET call_entry_id = NULL, call_id = NULL WHERE to_session_id = ? AND kind = 'task'",
      )
      .run(id);

    return owed.changes + dropped.changes > 0;
  });
}
