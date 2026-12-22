/**
 * Path: server/src/services.ts
 * Used by: server/src/{account,app,auth,environments,index,models}.ts, server/src/sessions/{attachment-routes,create,routes}.ts.
 * Purpose: What the whole server shares, opened once: its settings, main database, account credentials, sandboxes, sessions and the hourly sweep.
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';

import { Credentials } from './credentials.ts';
import { StateDb } from './db/state.ts';
import type { Env } from './env.ts';
import { Job } from './scheduler.ts';
import { sessionsRoot } from './sessions/host.ts';
import { Sessions } from './sessions/registry.ts';
import { Workspaces } from './workspaces/lifecycle.ts';
import { sweepSandboxes } from './workspaces/sweep.ts';

const SWEEP_MS = 60 * 60 * 1000;

/**
 * Opens the main database, and creates it on the first start only. Files of sessions it doesn't know are deleted at each
 * start (sessions/registry.ts), so a new one beside chats that are already there would delete them all.
 */
function openState({ DATA_DIR, MASTER_KEY }: Env): StateDb {
  const path = join(DATA_DIR, 'state.db');
  const sessions = sessionsRoot(DATA_DIR);

  if (!existsSync(path) && existsSync(sessions) && readdirSync(sessions).length > 0)
    throw new Error(
      `${path} is missing, but ${sessions} holds chats. Restore it from the same backup as they are from.`,
    );

  return new StateDb(path, MASTER_KEY);
}

export class Services {
  readonly env: Env;
  readonly db: StateDb;
  readonly credentials: Credentials;
  readonly workspaces: Workspaces;
  readonly sessions: Sessions;
  private readonly sweeper: Job;

  constructor(env: Env) {
    mkdirSync(env.DATA_DIR, { recursive: true, mode: 0o700 });
    this.env = env;
    this.db = openState(env);
    this.credentials = new Credentials(this.db, env);
    this.workspaces = new Workspaces(this.db, env);
    this.sessions = new Sessions(this);

    this.sweeper = new Job({
      name: 'sweep',
      step: async () => {
        await this.sweep();

        return true;
      },
      everyMs: SWEEP_MS,
      firstAfterMs: 0,
    });
  }

  /** Deletes for good what has outlived its keep. Sessions first, since their sandboxes go in the same sweep. */
  async sweep(): Promise<void> {
    await this.sessions.deleteExpired();
    await sweepSandboxes(this.db, this.env);
  }

  /** Starts the work the server does by itself. Called once, before the first request. */
  start() {
    this.sessions.start();
    this.sweeper.watch();
  }

  /** Waits for work in progress, then closes the database. */
  async close(): Promise<void> {
    // Together, so a sweep waiting on the sandboxes' provider can't use up the time the chats have to close. One cut
    // short is finished by the next.
    const swept = Effect.promise(() => this.sweeper.stop()).pipe(Effect.timeout('10 seconds'), Effect.ignore);
    await Promise.all([this.sessions.close(), Effect.runPromise(swept)]);
    this.db.close();
  }
}
