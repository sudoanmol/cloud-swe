/**
 * Path: server/src/services.ts
 * Used by: server/src/{account,app,auth,environments,index,models}.ts, server/src/sessions/attachment-routes.ts.
 * Purpose: What the whole server shares, opened once: its settings, main database and account credentials.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { Credentials } from './credentials.ts';
import { StateDb } from './db/state.ts';
import type { Env } from './env.ts';

export class Services {
  readonly env: Env;
  readonly db: StateDb;
  readonly credentials: Credentials;

  constructor(env: Env) {
    mkdirSync(env.DATA_DIR, { recursive: true, mode: 0o700 });
    this.env = env;
    this.db = new StateDb(join(env.DATA_DIR, 'state.db'), env.MASTER_KEY);
    this.credentials = new Credentials(this.db, env);
  }

  close() {
    this.db.close();
  }
}
