/**
 * Path: server/src/db/state.ts
 * Used by: server/src/{attachments,auth,credentials,environments,follow-ups,services,session-store}.ts, server/src/sandbox/{background,command-records,sync}.ts, server/src/sessions/{cancellation,create,host,list,messages,search}.ts, server/src/workspaces/{lifecycle,provision,store,sweep}.ts.
 * Purpose: The main SQLite database (state.db): opening and migrating it, transactions, and JSON and sealed columns.
 */

import { Database } from 'bun:sqlite';

import type { z } from 'zod';

import { MIGRATIONS } from './migrations.ts';
import { Vault } from './vault.ts';

export class StateDb {
  readonly sql: Database;
  readonly vault: Vault;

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

  private migrate() {
    const applied = this.sql.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;

    if (applied > MIGRATIONS.length) throw new Error('The database was written by a newer server');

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
