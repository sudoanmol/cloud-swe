import { Database, type SQLQueryBindings } from 'bun:sqlite';

import type { z } from 'zod';

import { MIGRATIONS } from './migrations.ts';
import { Vault } from './vault.ts';

export class StateDb {
  readonly sql: Database;
  readonly vault: Vault;
  /** Called after an environment was written or deleted, whoever did it. The server that runs sets it. */
  environmentChanged: () => void = () => undefined;
  readonly #listListeners = new Set<(sessionId: string) => void>();

  /** Opens the database at `path`, making it and applying the changes it lacks. */
  constructor(path: string, masterKey: string) {
    this.vault = new Vault(masterKey);
    this.sql = new Database(path, { create: true, strict: true });
    this.sql.run('PRAGMA journal_mode = WAL');
    // Every commit reaches the disk before the server acts on it. NORMAL may lose the newest when the machine loses
    // power: a command whose record is lost after its dispatch would run twice.
    this.sql.run('PRAGMA synchronous = FULL');
    this.sql.run('PRAGMA busy_timeout = 5000');
    this.sql.run('PRAGMA foreign_keys = ON');
    this.migrate();
  }

  /**
   * Calls `listener` with each session whose list row was written, or that was deleted, until the function it returns is
   * called. It may be in the middle of a transaction, so the listener reads later.
   */
  onListChange(listener: (sessionId: string) => void): () => void {
    this.#listListeners.add(listener);

    return () => this.#listListeners.delete(listener);
  }

  listChanged(sessionId: string) {
    for (const listener of this.#listListeners) listener(sessionId);
  }

  private migrate() {
    const applied = this.sql.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;

    if (applied > MIGRATIONS.length) throw new Error('The database was written by a newer server');

    // Its chats can't be read, so they are never touched. The table is one that no layout before this one had.
    if (applied > 0 && !this.sql.query("SELECT 1 FROM sqlite_schema WHERE name = 'thread_deliveries'").get())
      throw new Error('The database is from an older server. Start with a new data folder');

    for (const [index, change] of MIGRATIONS.entries()) {
      if (index < applied) continue;

      this.transaction(() => {
        this.sql.run(change);
        this.sql.run(`PRAGMA user_version = ${index + 1}`);
      });
    }
  }

  /**
   * Runs `work` as one write: all of it is kept, or none when it throws. SQLite answers synchronously and `work` cannot
   * wait for anything, so nothing else in the server runs between its reads and its writes.
   */
  transaction<T>(work: () => T extends Promise<infer _> ? never : T): T {
    return this.sql.transaction(work).immediate();
  }

  /** The records in the `record` column of the rows `sql` selects, each checked by its schema. */
  records<S extends z.ZodType>(schema: S, sql: string, ...params: SQLQueryBindings[]): z.output<S>[] {
    return this.sql
      .query<{ record: string }, SQLQueryBindings[]>(sql)
      .all(...params)
      .map(({ record }) => decode(schema, record));
  }

  /** The record of the one row `sql` selects, if there is one. */
  record<S extends z.ZodType>(schema: S, sql: string, ...params: SQLQueryBindings[]): z.output<S> | undefined {
    return this.records(schema, sql, ...params)[0];
  }

  /** One of the server's own settings. */
  value(key: string): Uint8Array | undefined {
    return this.sql.query<{ value: Uint8Array }, [string]>('SELECT value FROM kv WHERE key = ?').get(key)?.value;
  }

  setValue(key: string, value: Uint8Array) {
    this.sql.query('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(key, value);
  }

  close() {
    this.sql.close();
  }
}

/** A stored JSON record, checked by its schema. */
export const decode = <S extends z.ZodType>(schema: S, json: string): z.output<S> => schema.parse(JSON.parse(json));

/** The JSON to store for a record, checked by its schema first. */
export const encode = <S extends z.ZodType>(schema: S, record: z.input<S>): string =>
  JSON.stringify(schema.parse(record));

/** Whether a retry asks what the stored request asked. Both were read by one schema, so their keys are in one order. */
export const sameRequest = <T>(stored: T, retried: T) => JSON.stringify(stored) === JSON.stringify(retried);
