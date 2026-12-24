import { ModelProvider, SessionUsage, ThinkingEffort } from '@cloud-swe/protocol';
import type { Usage } from '@earendil-works/pi-ai';

import { decode, encode, type StateDb } from '../db/state.ts';
import { redactSecrets } from '../lib/redact.ts';
import {
  answers,
  type CallRef,
  decodeEntry,
  encodeEntry,
  type Entry,
  type EntryBody,
  spokenText,
  type StoredEntry,
} from './entries.ts';
import type { Fold } from './fold.ts';

/** The model and effort a conversation runs at. */
export type RunModel = { provider: ModelProvider; id: string; effort: ThinkingEffort };
export type Conversation = { id: number; model: RunModel };

/** Which entries to read. Both bounds are left out themselves. */
export type EntryRange = { after?: number; before?: number; limit?: number; newestFirst?: boolean };

/**
 * `line` is the conversation and those it was forked from, each with the last entry it shares (`upto`). It names one
 * parameter for the conversation and one for its session.
 */
const LINE = `WITH RECURSIVE line (id, parent, below, upto) AS (
  SELECT id, parent_conversation_id, forked_after_entry_id, ${Number.MAX_SAFE_INTEGER}
    FROM conversations WHERE id = $conversation AND session_id = $session
  UNION ALL
  SELECT up.id, up.parent_conversation_id, up.forked_after_entry_id, min(line.upto, line.below)
    FROM line JOIN conversations up ON up.id = line.parent
)`;

// Every entry the conversation shows, as `e`.
const IN_LINE = 'line JOIN entries e ON e.conversation_id = line.id AND e.id <= line.upto';

const COLUMNS =
  'e.id, e.kind, e.assistant_entry_id, e.tool_call_id, e.content_json, e.model_meta_json, e.usage_json, e.folded_text, e.created_at';

export const noUsage = (): SessionUsage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/**
 * One session's conversations: what was said, what the model runs at, its task list and what it all cost. Every method
 * is one synchronous read or write, as in SessionStore.
 */
export class Transcript {
  readonly #db: StateDb;
  readonly #session: string;
  readonly #secrets: () => string[];

  /** `secrets` gives every value the server knows that search must never show. */
  constructor(db: StateDb, session: string, secrets: () => string[]) {
    this.#db = db;
    this.#session = session;
    this.#secrets = secrets;
  }

  /** Makes a conversation, empty or with what another has up to and including one of its entries. */
  createConversation({ provider, id, effort }: RunModel, from?: { conversation: number; upto: number }): number {
    const { lastInsertRowid } = this.#db.sql
      .query(
        `INSERT INTO conversations
           (session_id, parent_conversation_id, forked_after_entry_id, provider, model_id, effort, created_at, folded_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, coalesce((SELECT folded_at FROM conversations WHERE id = ?2), 0))`,
      )
      .run(
        this.#session,
        from?.conversation ?? null,
        from?.upto ?? null,
        provider,
        id,
        effort,
        new Date().toISOString(),
      );

    return Number(lastInsertRowid);
  }

  conversation(id: number): Conversation | undefined {
    const row = this.#db.sql
      .query<{ provider: string; model_id: string; effort: string }, [number, string]>(
        'SELECT provider, model_id, effort FROM conversations WHERE id = ? AND session_id = ?',
      )
      .get(id, this.#session);

    if (!row) return undefined;

    return {
      id,
      model: {
        provider: ModelProvider.parse(row.provider),
        id: row.model_id,
        effort: ThinkingEffort.parse(row.effort),
      },
    };
  }

  /** As `conversation`, for one the session already refers to: a missing one is corruption. */
  requireConversation(id: number): Conversation {
    const conversation = this.conversation(id);

    if (!conversation) throw new Error('Missing conversation');

    return conversation;
  }

  /** Points a conversation at another model or effort, which its next model request uses. */
  setModel(conversation: number, { provider, id, effort }: RunModel) {
    this.#db.sql
      .query('UPDATE conversations SET provider = ?, model_id = ?, effort = ? WHERE id = ? AND session_id = ?')
      .run(provider, id, effort, conversation, this.#session);
  }

  /** The conversation's entries in a range, oldest first unless asked otherwise. */
  entries(conversation: number, { after = 0, before, limit = -1, newestFirst = false }: EntryRange = {}): Entry[] {
    const order = newestFirst ? 'DESC' : 'ASC';

    // The IDs come first, from an index alone: rows are read only for the entries that are wanted.
    return this.#db.sql
      .query<StoredEntry, Record<string, string | number>>(
        `${LINE}, wanted (id) AS (
           SELECT e.id FROM ${IN_LINE} WHERE e.id > $after AND e.id < $before ORDER BY e.id ${order} LIMIT $limit
         )
         SELECT ${COLUMNS} FROM wanted JOIN entries e ON e.id = wanted.id ORDER BY e.id ${order}`,
      )
      .all({
        conversation,
        session: this.#session,
        after,
        before: before ?? Number.MAX_SAFE_INTEGER,
        limit,
      })
      .map(decodeEntry);
  }

  /** The entry, when the conversation shows it. */
  entry(conversation: number, id: number): Entry | undefined {
    return this.entries(conversation, { after: id - 1, before: id + 1 })[0];
  }

  /** The newest entry of some kinds, by default of any. */
  newest(conversation: number, ...kinds: EntryBody['kind'][]): Entry | undefined {
    const row = this.#db.sql
      .query<StoredEntry, Record<string, string | number>>(
        `${LINE} SELECT ${COLUMNS} FROM ${IN_LINE}
         ${kinds.length > 0 ? 'WHERE e.kind IN (SELECT value FROM json_each($kinds))' : ''}
         ORDER BY e.id DESC LIMIT 1`,
      )
      .get({ conversation, session: this.#session, ...(kinds.length > 0 && { kinds: JSON.stringify(kinds) }) });

    return row ? decodeEntry(row) : undefined;
  }

  /** The ID of the newest entry, or 0 in an empty conversation. */
  newestId(conversation: number): number {
    const row = this.#db.sql
      .query<{ id: number | null }, Record<string, string | number>>(`${LINE} SELECT max(e.id) AS id FROM ${IN_LINE}`)
      .get({ conversation, session: this.#session });

    return row?.id ?? 0;
  }

  /** What the model has read: the newest summary, if there is one, and every entry it doesn't stand for. */
  context(conversation: number): Entry[] {
    const summary = this.newest(conversation, 'compaction');
    if (summary?.kind !== 'compaction') return this.entries(conversation);
    const kept = this.entries(conversation, { after: summary.compaction.firstKept - 1 });

    return [summary, ...kept.filter(({ kind }) => kind !== 'compaction')];
  }

  /** Adds an entry, with its cost and what search finds it by. */
  append(conversation: number, body: EntryBody, createdAt = new Date().toISOString()): Entry {
    const columns = encodeEntry(body);
    const spoken = spokenText(body);

    return this.#db.transaction(() => {
      const { lastInsertRowid } = this.#db.sql
        .query(
          `INSERT INTO entries (session_id, conversation_id, kind, assistant_entry_id, tool_call_id, content_json,
             model_meta_json, usage_json, search_text, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.#session,
          conversation,
          columns.kind,
          columns.assistant_entry_id,
          columns.tool_call_id,
          columns.content_json,
          columns.model_meta_json,
          columns.usage_json,
          spoken === undefined ? null : redactSecrets(spoken, this.#secrets()),
          createdAt,
        );

      if (body.kind === 'assistant') this.addUsage(body.message.usage);
      if (body.kind === 'compaction') this.addUsage(body.usage);

      return { ...body, id: Number(lastInsertRowid), createdAt };
    });
  }

  /** The newest entry when what the model reads of the conversation's old output last changed, or 0. */
  foldedAt(conversation: number): number {
    const row = this.#db.sql
      .query<{ at: number }, [number, string]>(
        'SELECT folded_at AS at FROM conversations WHERE id = ? AND session_id = ?',
      )
      .get(conversation, this.#session);

    return row?.at ?? 0;
  }

  /** Shows the model less of some old results from now on. */
  fold(conversation: number, folds: readonly Fold[]) {
    const { sql } = this.#db;
    const save = sql.query('UPDATE entries SET folded_text = ? WHERE id = ? AND session_id = ?');
    for (const { id, text } of folds) save.run(text, id, this.#session);

    sql
      .query('UPDATE conversations SET folded_at = ? WHERE id = ? AND session_id = ?')
      .run(this.newest(conversation, 'assistant')?.id ?? 0, conversation, this.#session);
  }

  /** Whether a call still has no result, in whichever conversation made it. */
  unanswered({ entryId, callId }: CallRef): boolean {
    return !this.#db.sql
      .query(
        `SELECT 1 FROM entries WHERE session_id = ?1 AND kind = 'tool_result' AND id > ?2
           AND assistant_entry_id = ?2 AND ${answers('?3')}`,
      )
      .get(this.#session, entryId, callId);
  }

  /** Takes the entries from `from` on out of search and the chat list, after a rewind cut them off. */
  forget(from: number) {
    this.#db.sql
      .query('UPDATE entries SET search_text = NULL WHERE session_id = ? AND id >= ? AND search_text IS NOT NULL')
      .run(this.#session, from);
  }

  /** The newest thing the person or the agent said. */
  newestSpoken(): string | undefined {
    return this.#db.sql
      .query<{ text: string }, [string]>(
        `SELECT search_text AS text FROM entries WHERE session_id = ? AND search_text IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(this.#session)?.text;
  }

  /** What the session has spent, in every conversation it had. */
  usage(): SessionUsage {
    const row = this.#db.sql
      .query<{ usage: string }, [string]>('SELECT usage_json AS usage FROM sessions WHERE id = ?')
      .get(this.#session);

    return row ? decode(SessionUsage, row.usage) : noUsage();
  }

  /** Adds what a model request cost. */
  addUsage(usage: Usage) {
    const total = this.usage();

    for (const count of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const)
      total[count] += usage[count];

    for (const part of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const)
      total.cost[part] += usage.cost[part];

    this.#db.sql
      .query('UPDATE sessions SET usage_json = ? WHERE id = ?')
      .run(encode(SessionUsage, total), this.#session);
  }

  /** The task list as of the conversation's newest entry, as tools/todo.ts wrote it. */
  todos(conversation: number): string | undefined {
    return this.#db.sql
      .query<{ record: string }, Record<string, string | number>>(
        `${LINE} SELECT t.record FROM line JOIN todos t
           ON t.session_id = $session AND t.conversation_id = line.id AND t.after_entry <= line.upto
         ORDER BY t.after_entry DESC LIMIT 1`,
      )
      .get({ conversation, session: this.#session })?.record;
  }

  saveTodos(conversation: number, json: string) {
    this.#db.sql
      .query('INSERT OR REPLACE INTO todos (session_id, conversation_id, after_entry, record) VALUES (?, ?, ?, ?)')
      .run(this.#session, conversation, this.newestId(conversation), json);
  }

  /** What the agent's scripts keep, unless a rewind cut off the last script that changed it. */
  scriptState(conversation: number): string | undefined {
    return this.#db.sql
      .query<{ record: string }, Record<string, string | number>>(
        `${LINE} SELECT s.record FROM line JOIN script_state s
           ON s.session_id = $session AND s.conversation_id = line.id AND s.after_entry <= line.upto`,
      )
      .get({ conversation, session: this.#session })?.record;
  }

  saveScriptState(conversation: number, json: string) {
    this.#db.sql
      .query(
        'INSERT OR REPLACE INTO script_state (session_id, conversation_id, after_entry, record) VALUES (?, ?, ?, ?)',
      )
      .run(this.#session, conversation, this.newestId(conversation), json);
  }
}
