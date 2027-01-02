import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Session } from '@cloud-swe/protocol';

import { attachmentsRoot } from '../attachments/attachments.ts';
import { pushKeys } from '../environments/sync.ts';
import { SessionStore } from '../harness/session-store.ts';
import { type Delegated, type NewTask, sharing, subagents, type Threads } from '../harness/threads.ts';
import { failure, logEvent, logFault, type Result, success } from '../lib/errors.ts';
import { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { SessionCreation } from '../sandboxes/store.ts';
import type { Services } from '../services.ts';
import { SessionController } from './controller.ts';
import { createSubagent } from './create.ts';
import { knownSecrets } from './session-host.ts';

const KEY_PUSH_RETRY_MS = 30_000;

export class Sessions implements Threads {
  private readonly deps: Services;
  private readonly controllers = new Map<string, SessionController>();
  private readonly keyPush: Job;

  constructor(deps: Services) {
    this.deps = deps;
    this.keyPush = new Job({
      name: 'key-push',
      step: () => this.pushKeys(),
      everyMs: KEY_PUSH_RETRY_MS,
      firstAfterMs: 0,
    });
    deps.db.environmentChanged = () => this.keyPush.watch();
  }

  private exists(id: string): boolean {
    return this.deps.db.sql.query('SELECT 1 FROM sessions WHERE id = ?').get(id) !== null;
  }

  private controller(id: string): SessionController {
    const known = this.controllers.get(id);

    if (known) return known;
    const controller = new SessionController(this.deps, id);
    this.controllers.set(id, controller);

    return controller;
  }

  /** The session's controller, or undefined when no session has the ID. */
  get(id: string): SessionController | undefined {
    return this.exists(id) ? this.controller(id) : undefined;
  }

  /** Sets up the session of an admitted creation. Repeating it finds the same session. */
  initialize(creation: SessionCreation): Promise<Result<Session>> {
    return this.controller(creation.sessionId).initialize(creation);
  }

  /** Sets up a session's new sandbox, unless the session was deleted while it was being made. */
  async prepareSandbox(creation: SessionCreation, sandbox: Sandbox): Promise<void> {
    await this.get(creation.sessionId)?.prepareSandbox(creation, sandbox);
  }

  /** What the session's clients see of its sandbox changed: it was made, could not be, or waits for room. */
  sandboxChanged(sessionId: string) {
    for (const id of sharing(this.deps.db, sessionId)) this.changed(id);
  }

  changed(id: string) {
    this.controllers.get(id)?.publish();
  }

  async delegate(parent: string, task: NewTask): Promise<Result<Delegated>> {
    const above = this.controller(parent);

    const made = await createSubagent(this.deps, parent, task, {
      makeWorktree: () => above.makeWorktree(task),
      dropWorktree: (worktree) => above.dropWorktree(worktree),
    });

    if (!made.ok || !(task.hasOwnSandbox || task.hasWorktree)) return made;
    if ('leftOut' in made.value) return made;

    return success({ ...made.value, leftOut: await above.leftOut(task.asking.signal) });
  }

  arrived(id: string) {
    this.get(id)?.arrived();
  }

  stop(id: string) {
    this.get(id)?.stopTask();
  }

  secrets(id: string): string[] {
    return knownSecrets(this.deps, id);
  }

  /** Gives every sandbox the keys that changed. Returns whether one couldn't be reached. */
  private async pushKeys(): Promise<boolean> {
    const { env, db, credentials } = this.deps;

    const chats = db.sql
      .query<{ id: string }, []>(
        `SELECT DISTINCT session_id AS id FROM workspaces WHERE record ->> 'state' IN ('running', 'stopped')
           AND session_id IN (SELECT id FROM sessions)`,
      )
      .all();

    // A chat that is open takes turns with its own syncs. Any other is not opened for this.
    const again = await Promise.all(
      chats.map(
        ({ id }) =>
          this.controllers.get(id)?.pushKeys() ?? pushKeys({ env, credentials, store: new SessionStore(db, id) }),
      ),
    );

    return again.some(Boolean);
  }

  /** Called once, before the first request: clears what a stop cut short, and goes on with the work it left. */
  start() {
    this.removeLeftovers();
    // First, so a tool call that goes on finds its sandbox being made.
    this.deps.workspaces.recover();

    const unfinished = this.deps.db.sql
      .query<{ id: string }, []>(
        `SELECT id FROM sessions WHERE awake
           OR EXISTS (SELECT 1 FROM commands WHERE session_id = sessions.id AND open)
           OR EXISTS (SELECT 1 FROM background_commands
                      WHERE session_id = sessions.id AND (record ->> 'wakeAt' IS NOT NULL
                        OR (record ->> 'endedAt' IS NULL AND record ->> '$.record.stoppedBy' IS NOT NULL)))
           OR EXISTS (SELECT 1 FROM follow_ups WHERE session_id = sessions.id AND owed)
           OR EXISTS (SELECT 1 FROM thread_deliveries WHERE to_session_id = sessions.id AND status IN ('held', 'pending'))`,
      )
      .all();

    for (const { id } of unfinished) {
      logEvent('Chat goes on after a restart', { chat: id });
      this.controller(id).resume();
    }

    // A stop may have come between a change and its push.
    this.keyPush.watch();
  }

  /** Deletes the files of uploads and sessions that have no row: ones cut off while being created or deleted. */
  private removeLeftovers() {
    this.deps.uploads.removeLeftovers();
    const root = attachmentsRoot(this.deps.env.DATA_DIR);
    mkdirSync(root, { recursive: true, mode: 0o700 });

    for (const id of readdirSync(root)) if (!this.exists(id)) rmSync(join(root, id), { recursive: true, force: true });
  }

  /**
   * Deletes a session and its subagents for good, unless one of them works. Images that can't be deleted now go at the
   * next start.
   */
  async remove(id: string): Promise<Result<void>> {
    const { db } = this.deps;

    const family = db.transaction(() => {
      if (!this.exists(id)) return 'session_not_found';
      const ids = [id, ...subagents(db, id).map((child) => child.id)];
      if (ids.some((one) => this.controller(one).isWorking)) return 'session_not_idle';
      for (const one of ids) this.controller(one).deleteRow();

      return ids;
    });

    if (typeof family === 'string') return failure(family);

    await Promise.all(
      family.map(async (one) => {
        await this.controller(one)
          .clear()
          .catch((error: unknown) => logFault('Session not cleared', error, { chat: one }));
        this.controllers.delete(one);
      }),
    );

    return success(undefined);
  }

  /** Stops every session's work, which goes on after the next start. */
  async close(): Promise<void> {
    await Promise.all([this.keyPush.stop(), ...[...this.controllers.values()].map((controller) => controller.close())]);
  }
}
