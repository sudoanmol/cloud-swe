import { Database, SQLiteError } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ChatGptSignIns } from './account/chatgpt.ts';
import { Credentials } from './account/credentials.ts';
import { ModelLists } from './account/model-lists.ts';
import { attachmentsRoot } from './attachments/attachments.ts';
import { forgetPlaced, placingSettled } from './attachments/placing.ts';
import { Uploads } from './attachments/uploads.ts';
import { StateDb } from './db/state.ts';
import type { Env } from './env.ts';
import { forgetEnvFile, wantedHeaders } from './environments/sync.ts';
import { SessionStore } from './harness/session-store.ts';
import { waitAtMost } from './lib/concurrency.ts';
import { Job } from './lib/job.ts';
import { Mcp } from './mcp/index.ts';
import { Workspaces } from './sandboxes/lifecycle.ts';
import { chatOf, installationId } from './sandboxes/store.ts';
import { sweepSandboxes } from './sandboxes/sweep.ts';
import { headersFrom } from './sandboxes/tunnels.ts';
import { sandboxUse } from './sessions/keep-alive.ts';
import { LiveSockets } from './sessions/live-socket.ts';
import { Sessions } from './sessions/registry.ts';
import { tellWentBack } from './sessions/workspace-ready.ts';

const SWEEP_MS = 60 * 60 * 1000;

/**
 * Makes this the only server on the data folder for as long as the process lives, however it ends. A second one would run
 * the same chats. The lock is that of an open transaction in a file of its own, so a backup can still read `state.db`.
 */
function lockFolder(folder: string): Database {
  const lock = new Database(join(folder, 'lock'), { create: true });

  try {
    lock.run('BEGIN EXCLUSIVE');

    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof SQLiteError && error.code === 'SQLITE_BUSY')
      throw new Error(`Another server runs on ${folder}`, { cause: error });
    throw error;
  }
}

/**
 * Opens the main database, and creates it on the first start only. Files of sessions it doesn't know are deleted at each
 * start (sessions/registry.ts), so a new one beside chats that are already there would delete them all.
 */
function openState({ DATA_DIR, MASTER_KEY }: Env): StateDb {
  const path = join(DATA_DIR, 'state.db');
  const attachments = attachmentsRoot(DATA_DIR);

  if (!existsSync(path) && existsSync(attachments) && readdirSync(attachments).length > 0)
    throw new Error(
      `${path} is missing, but ${attachments} holds chats' files. Restore it from the same backup as they are from.`,
    );

  return new StateDb(path, MASTER_KEY);
}

export class Services {
  readonly env: Env;
  readonly db: StateDb;
  readonly credentials: Credentials;
  readonly chatGpt: ChatGptSignIns;
  readonly modelLists: ModelLists;
  readonly mcp: Mcp;
  readonly uploads: Uploads;
  readonly workspaces: Workspaces;
  readonly sessions: Sessions;
  readonly live: LiveSockets;
  private readonly sweeper: Job;
  private readonly lock: Database;

  constructor(env: Env) {
    mkdirSync(env.DATA_DIR, { recursive: true, mode: 0o700 });
    this.env = env;
    // First: opening the database may change its layout under a server that runs.
    this.lock = lockFolder(env.DATA_DIR);

    try {
      this.db = openState(env);
    } catch (error) {
      this.lock.close();
      throw error;
    }

    this.credentials = new Credentials(this.db, env);
    this.chatGpt = new ChatGptSignIns(this.credentials, installationId(this.db));
    this.modelLists = new ModelLists(this.credentials);

    this.mcp = new Mcp(this.db, env);
    this.uploads = new Uploads(this.db, env.DATA_DIR);

    this.workspaces = new Workspaces(
      this.db,
      env,
      {
        prepare: (creation, sandbox) => this.sessions.prepareSandbox(creation, sandbox),
        changed: (sessionId) => this.sessions.sandboxChanged(sessionId),
      },
      {
        use: (sessionId) => sandboxUse(this.db, sessionId),
        starts: (sessionId) => {
          forgetEnvFile(new SessionStore(this.db, sessionId));
          forgetPlaced(this.db, sessionId);
        },
        goesBack: (sessionId, savedAt) => tellWentBack(this.db, sessionId, savedAt),
      },
    );

    headersFrom(async (sandboxId) => {
      const chat = chatOf(this.db, sandboxId);

      // Nothing runs yet in one without a row, and its set-up brings them.
      return chat ? wantedHeaders({ env, credentials: this.credentials, store: new SessionStore(this.db, chat) }) : {};
    });

    this.sessions = new Sessions(this);
    this.live = new LiveSockets(this);

    this.sweeper = new Job({
      name: 'sweep',
      step: async () => {
        this.uploads.sweep();
        await this.sweep();

        return true;
      },
      everyMs: SWEEP_MS,
      firstAfterMs: 0,
    });
  }

  /** Deletes the sandboxes nobody needs any more. */
  sweep(): Promise<void> {
    return sweepSandboxes(this.db, this.env);
  }

  /** Sweeps now, for a chat that was just deleted, rather than at the next hour. */
  sweepSoon() {
    this.sweeper.watch();
  }

  /** Starts the work the server does by itself. Called once, before the first request. */
  start() {
    this.sessions.start();
    this.sweeper.watch();
  }

  /** Waits for work in progress, then closes the database. */
  async close(): Promise<void> {
    this.live.close();
    const provider = () => Promise.all([this.sweeper.stop(), this.workspaces.idle()]);

    // Together, so a wait on the sandboxes' provider can't use up the time the chats have to close. A sweep cut short is
    // finished by the next, and a sandbox still being made by the next start.
    await Promise.all([this.sessions.close(), this.mcp.close(), this.chatGpt.close(), waitAtMost(10_000, provider)]);
    // A file on its way into a sandbox outlives the call that waited for it, and is noted once it is there.
    await waitAtMost(10_000, placingSettled);
    // pi-ai gives a renewal 15 seconds, also when the request that asked for it was stopped.
    await waitAtMost(15_000, () => this.credentials.settled());
    this.db.close();
    this.lock.close();
  }
}
