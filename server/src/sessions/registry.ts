import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Session } from '@cloud-swe/protocol';

import { SessionStore } from '../harness/session-store.ts';
import type { Delegated, NewTask, Threads } from '../harness/threads.ts';
import { attachmentsRoot } from '../images/attachments.ts';
import { logFault, type Result } from '../lib/errors.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { SessionCreation } from '../sandboxes/store.ts';
import type { Services } from '../services.ts';
import { SessionController } from './controller.ts';
import { createSubagent } from './create.ts';
import { knownSecrets } from './session-host.ts';

export class Sessions implements Threads {
  private readonly deps: Services;
  private readonly controllers = new Map<string, SessionController>();

  constructor(deps: Services) {
    this.deps = deps;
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

  /** The session's first sandbox is ready, or could not be made: its clients see which. */
  sandboxSettled(sessionId: string) {
    this.controllers.get(sessionId)?.publish();
  }

  delegate(parent: string, task: NewTask): Promise<Result<Delegated>> {
    return createSubagent(this.deps, parent, task, () => this.controller(parent).packBase(task.signal));
  }

  arrived(id: string) {
    this.get(id)?.arrived();
  }

  stop(id: string) {
    this.get(id)?.stopTask();
  }

  secrets(id: string): string[] {
    return knownSecrets(this.deps, new SessionStore(this.deps.db, id).session()?.environment);
  }

  /** Called once, before the first request: clears what a stop cut short, and goes on with the work it left. */
  start() {
    this.removeLeftovers();
    // First, so a tool call that goes on finds its sandbox being made.
    this.deps.workspaces.recover();

    const unfinished = this.deps.db.sql
      .query<{ id: string }, []>(
        `SELECT id FROM sessions WHERE awake
           OR EXISTS (SELECT 1 FROM compactions WHERE session_id = sessions.id AND status = 'running')
           OR EXISTS (SELECT 1 FROM commands WHERE session_id = sessions.id AND open)
           OR EXISTS (SELECT 1 FROM background_commands
                      WHERE session_id = sessions.id AND (record ->> 'wakeAt' IS NOT NULL
                        OR (record ->> 'endedAt' IS NULL AND record ->> '$.record.stoppedBy' IS NOT NULL)))
           OR EXISTS (SELECT 1 FROM follow_ups WHERE session_id = sessions.id AND owed)
           OR EXISTS (SELECT 1 FROM thread_deliveries WHERE to_session_id = sessions.id AND status = 'pending')`,
      )
      .all();

    for (const { id } of unfinished) this.controller(id).resume();
  }

  /** Deletes the files of sessions that have no row: ones cut off while being created or deleted. */
  private removeLeftovers() {
    const root = attachmentsRoot(this.deps.env.DATA_DIR);
    mkdirSync(root, { recursive: true, mode: 0o700 });

    for (const id of readdirSync(root)) if (!this.exists(id)) rmSync(join(root, id), { recursive: true, force: true });
  }

  /** Deletes every session archived longer ago than the retention. One that fails is tried again by the next sweep. */
  async deleteExpired(): Promise<void> {
    const cutoff = new Date(Date.now() - this.deps.env.ARCHIVE_RETENTION_DAYS * 86_400_000).toISOString();

    const due = this.deps.db.sql
      .query<{ id: string }, [string]>('SELECT id FROM sessions WHERE archived_at <= ? ORDER BY archived_at')
      .all(cutoff);

    for (const { id } of due) {
      try {
        if (await this.controller(id).remove(cutoff)) this.controllers.delete(id);
      } catch (error) {
        logFault('Session deletion failed', error, id);
      }
    }
  }

  /** Stops every session's work, which goes on after the next start. */
  async close(): Promise<void> {
    await Promise.all([...this.controllers.values()].map((controller) => controller.close()));
  }
}
