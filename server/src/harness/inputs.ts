import { type CompactionReason, MessageMode, OperationId, RunFailureCode, RunId, Timestamp } from '@cloud-swe/protocol';
import { z } from 'zod';

import { decode, type StateDb } from '../db/state.ts';
import { logEvent } from '../lib/errors.ts';
import { StoredAttachment } from './entries.ts';
import { isFromPerson, type Said, Sender } from './said.ts';
import type { Transcript } from './store.ts';

const Attachments = z.array(StoredAttachment);

/** Why a run or a compaction failed, in the words a client shows. */
const Failure = z.object({ code: RunFailureCode, message: z.string().min(1) });

export type Failure = z.infer<typeof Failure>;

/** How often in a row the model has failed for it, and while it waits, when it is asked again. */
const Retry = z.object({ count: z.int(), at: Timestamp.nullable() });

const InputStatus = z.enum(['queued', 'running', 'done', 'cancelled', 'failed']);

/** A message to the model: waiting (`queued`), part of the run going on (`running`), or of one that ended. */
const Input = z.object({
  id: z.int(),
  conversationId: z.int(),
  operationId: OperationId,
  runId: RunId,
  mode: MessageMode,
  status: InputStatus,
  ...Sender.shape,
  text: z.string(),
  attachments: Attachments,
  // Context the server put with it, an entry of its own just before the message.
  notice: z.string().nullable(),
  placedEntryId: z.int().nullable(),
  retry: Retry,
  error: Failure.nullable(),
  createdAt: Timestamp,
});

export type Input = z.infer<typeof Input>;
export type NewInput = Said &
  Pick<Input, 'operationId' | 'runId' | 'mode' | 'attachments' | 'notice'> & {
    /** How many steps another chat's message is from a person's. */
    hops?: number;
  };

export type Compaction = {
  id: number;
  reason: CompactionReason;
  instructions: string | null;
  retry: z.infer<typeof Retry>;
  error: Failure | null;
};

type InputRow = {
  id: number;
  conversation_id: number;
  operation_id: string;
  run_id: string;
  mode: string;
  status: string;
  sender_json: string;
  text: string;
  attachments_json: string;
  notice: string | null;
  placed_entry_id: number | null;
  retry_count: number;
  retry_at: string | null;
  error_json: string | null;
  created_at: string;
};

const inputOf = (row: InputRow): Input =>
  Input.parse({
    id: row.id,
    conversationId: row.conversation_id,
    operationId: row.operation_id,
    runId: row.run_id,
    mode: row.mode,
    status: row.status,
    ...decode(Sender, row.sender_json),
    text: row.text,
    attachments: decode(Attachments, row.attachments_json),
    notice: row.notice,
    placedEntryId: row.placed_entry_id,
    retry: { count: row.retry_count, at: row.retry_at },
    error: row.error_json === null ? null : decode(Failure, row.error_json),
    createdAt: row.created_at,
  });

type CompactionRow = {
  id: number;
  reason: CompactionReason;
  instructions: string | null;
  retry_count: number;
  retry_at: string | null;
  error_json: string | null;
};

/** What one model request is for, which its retries are counted on: a run's first input, or a compaction. */
export type RetryOwner = { table: 'inputs' | 'compactions'; id: number };

/**
 * One session's messages to the model and its compactions. The inputs `running` in a conversation are its run: they are
 * answered together, and end together. Every method is one synchronous read or write.
 */
export class Inputs {
  readonly #db: StateDb;
  readonly #session: string;
  readonly #transcript: Transcript;

  constructor(db: StateDb, session: string, transcript: Transcript) {
    this.#db = db;
    this.#session = session;
    this.#transcript = transcript;
  }

  #select(where: string, ...params: (string | number)[]): Input[] {
    return this.#db.sql
      .query<InputRow, (string | number)[]>(`SELECT * FROM inputs WHERE ${where}`)
      .all(...params)
      .map(inputOf);
  }

  /** The message an operation ID names, in any conversation of the session. */
  find(operationId: string): Input | undefined {
    return this.#select('session_id = ? AND operation_id = ?', this.#session, operationId)[0];
  }

  /** The conversation's run, in the order its messages were sent. Empty when none is going on. */
  running(conversation: number): Input[] {
    return this.#select("conversation_id = ? AND status = 'running' ORDER BY id", conversation);
  }

  /** The messages waiting, in the order they were sent. */
  queued(conversation: number): Input[] {
    return this.#select("conversation_id = ? AND status = 'queued' ORDER BY id", conversation);
  }

  /** Whether something the person sent waits to join the run. */
  hasSteer(conversation: number): boolean {
    return this.queued(conversation).some((input) => input.mode === 'steer' && isFromPerson(input));
  }

  /** The message placed last, which belongs to the newest run. Messages are not always placed in the order sent. */
  lastPlaced(conversation: number): Input | undefined {
    return this.#select(
      'conversation_id = ? AND placed_entry_id IS NOT NULL ORDER BY placed_entry_id DESC LIMIT 1',
      conversation,
    )[0];
  }

  /** Adds a message to the queue. */
  add(conversation: number, input: NewInput): Input {
    const { lastInsertRowid } = this.#db.sql
      .query(
        `INSERT INTO inputs (session_id, conversation_id, operation_id, run_id, mode, status, sender_json, text,
           attachments_json, notice, hop_count, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.#session,
        conversation,
        input.operationId,
        input.runId,
        input.mode,
        JSON.stringify(Sender.parse(input)),
        input.text,
        JSON.stringify(Attachments.parse(input.attachments)),
        input.notice,
        input.hops ?? 0,
        new Date().toISOString(),
      );

    const [added] = this.#select('id = ?', Number(lastInsertRowid));
    if (!added) throw new Error('A message was not saved');

    return added;
  }

  /** Puts a waiting message into the transcript, as part of the run going on or the first of one. */
  place(input: Input, steered: boolean) {
    const { conversationId, notice } = input;

    this.#db.transaction(() => {
      if (notice !== null)
        this.#transcript.append(conversationId, { kind: 'notice', notice: { text: notice, source: 'server' } });

      const { id } = this.#transcript.append(conversationId, {
        kind: 'user',
        user: { ...input, steered },
      });

      this.#db.sql.query("UPDATE inputs SET status = 'running', placed_entry_id = ? WHERE id = ?").run(id, input.id);
    });
  }

  /** The steers waiting join the run. */
  placeSteers(conversation: number) {
    for (const input of this.queued(conversation)) if (input.mode === 'steer') this.place(input, true);
  }

  /** Starts the next run, if messages wait: every steer, and the first of the others, in the order they were sent. */
  placeNext(conversation: number) {
    const queued = this.queued(conversation);
    const first = queued.find(({ mode }) => mode !== 'steer');

    const next = queued.filter((input) => input.mode === 'steer' || input === first);
    for (const input of next) this.place(input, false);
    if (next[0]) logEvent('Run started', { chat: this.#session, run: next[0].runId });
  }

  /** Ends some messages, the run's or waiting ones. */
  settle(inputs: readonly Input[], status: 'done' | 'cancelled' | 'failed', error?: Failure) {
    const update = this.#db.sql.query('UPDATE inputs SET status = ?, retry_at = NULL, error_json = ? WHERE id = ?');
    for (const { id } of inputs) update.run(status, error ? JSON.stringify(Failure.parse(error)) : null, id);
  }

  /** Saves how often in a row the model has failed for `owner`, and the next try, if one is due. */
  setRetry({ table, id }: RetryOwner, count: number, next?: { at: string; error: Failure }) {
    this.#db.sql
      .query(`UPDATE ${table} SET retry_count = ?, retry_at = ?, error_json = ? WHERE id = ?`)
      .run(count, next?.at ?? null, next ? JSON.stringify(next.error) : null, id);
  }

  #compaction(where: string, conversation: number): Compaction | undefined {
    const row = this.#db.sql
      .query<CompactionRow, [number]>(
        `SELECT id, reason, instructions, retry_count, retry_at, error_json FROM compactions
         WHERE conversation_id = ? AND ${where}`,
      )
      .get(conversation);

    if (!row) return undefined;

    return {
      id: row.id,
      reason: row.reason,
      instructions: row.instructions,
      retry: { count: row.retry_count, at: row.retry_at },
      error: row.error_json === null ? null : decode(Failure, row.error_json),
    };
  }

  /** The compaction going on, if there is one. */
  compaction(conversation: number): Compaction | undefined {
    return this.#compaction("status = 'running'", conversation);
  }

  /** The newest compaction, if it failed. */
  compactionFailure(conversation: number): Compaction | undefined {
    return this.#compaction(
      "status = 'failed' AND id = (SELECT max(id) FROM compactions same WHERE same.conversation_id = compactions.conversation_id)",
      conversation,
    );
  }

  startCompaction(conversation: number, reason: CompactionReason, instructions?: string) {
    this.#db.sql
      .query(
        `INSERT INTO compactions (session_id, conversation_id, reason, instructions, status, created_at)
         VALUES (?, ?, ?, ?, 'running', ?)`,
      )
      .run(this.#session, conversation, reason, instructions ?? null, new Date().toISOString());
  }

  endCompaction({ id }: Compaction, status: 'done' | 'cancelled' | 'failed', error?: Failure) {
    this.#db.sql
      .query('UPDATE compactions SET status = ?, retry_at = NULL, error_json = ? WHERE id = ?')
      .run(status, error ? JSON.stringify(Failure.parse(error)) : null, id);
  }
}
