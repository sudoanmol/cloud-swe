/**
 * Path: server/src/services.ts
 * Used by: server/src/{account,app,auth,environments,index,models}.ts, server/src/sessions/attachment-routes.ts.
 * Purpose: What the whole server shares, opened once: its settings, main database, account credentials, sandboxes and the hourly sweep.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { Credentials } from './credentials.ts';
import { StateDb } from './db/state.ts';
import type { Env } from './env.ts';
import { Job } from './scheduler.ts';
import { Workspaces } from './workspaces/lifecycle.ts';
import { sweepSandboxes } from './workspaces/sweep.ts';

const SWEEP_MS = 60 * 60 * 1000;

export class Services {
  readonly env: Env;
  readonly db: StateDb;
  readonly credentials: Credentials;
  readonly workspaces: Workspaces;
  private readonly sweeper: Job;

  constructor(env: Env) {
    mkdirSync(env.DATA_DIR, { recursive: true, mode: 0o700 });
    this.env = env;
    this.db = new StateDb(join(env.DATA_DIR, 'state.db'), env.MASTER_KEY);
    this.credentials = new Credentials(this.db, env);
    this.workspaces = new Workspaces(this.db, env);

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

  /** Deletes for good what has outlived its keep. */
  async sweep(): Promise<void> {
    await sweepSandboxes(this.db, this.env);
  }

  /** Starts the work the server does by itself. */
  start() {
    this.sweeper.watch();
  }

  /** Waits for work in progress, then closes the database. */
  async close(): Promise<void> {
    await this.sweeper.stop();
    this.db.close();
  }
}
