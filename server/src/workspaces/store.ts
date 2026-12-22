/**
 * Path: server/src/workspaces/store.ts
 * Used by: server/src/sessions/{controller,create}.ts, server/src/workspaces/{lifecycle,provision,sweep}.ts.
 * Purpose: The rows behind sandboxes: session creations and replacements, the slots held while a sandbox is being made, and every sandbox with its last known state.
 */

import { SessionCreation, WorkspaceEntry } from '@cloud-swe/protocol/storage';

import { decode, encode, type StateDb } from '../db/state.ts';

// After a day, a creation that never got a sandbox row no longer holds a slot: any sandbox it made has long since
// paused at its first deadline, and a paused E2B sandbox doesn't run.
const PROVISIONING_MS = 24 * 60 * 60 * 1000;

/**
 * This installation's own random ID, made on first use. Every sandbox it creates is stamped with it, and the orphan
 * sweep only ever considers sandboxes that carry it, so production, local dev and test runs never touch each other's.
 */
export function installationId(db: StateDb): string {
  return db.transaction(() => {
    const stored = db.sql
      .query<{ value: Uint8Array }, []>("SELECT value FROM kv WHERE key = 'installation-id'")
      .get()?.value;

    if (stored) return new TextDecoder().decode(stored);
    const id = crypto.randomUUID();
    db.sql.query("INSERT INTO kv (key, value) VALUES ('installation-id', ?)").run(new TextEncoder().encode(id));

    return id;
  });
}

/** What a creation request made. `deleted` once its session has been deleted, so a retry can't bring it back. */
export function readCreation(
  db: StateDb,
  operationId: string,
): { creation: SessionCreation; deleted: boolean } | undefined {
  const row = db.sql
    .query<{ record: string; deleted_at: string | null }, [string]>(
      'SELECT record, deleted_at FROM creations WHERE operation_id = ?',
    )
    .get(operationId);

  return row ? { creation: decode(SessionCreation, row.record), deleted: row.deleted_at !== null } : undefined;
}

/** The creation that made a session, whose template a replacement sandbox reuses. Undefined once it is deleted. */
export function sessionCreation(db: StateDb, sessionId: string): SessionCreation | undefined {
  const row = db.sql
    .query<{ record: string }, [string]>('SELECT record FROM creations WHERE session_id = ? AND deleted_at IS NULL')
    .get(sessionId);

  return row ? decode(SessionCreation, row.record) : undefined;
}

/** The intent and the slot it holds are one write, so the cap sees a sandbox about to exist. */
export function writeCreation(db: StateDb, creation: SessionCreation) {
  db.transaction(() => {
    db.sql
      .query('INSERT INTO creations (operation_id, session_id, record) VALUES (?, ?, ?)')
      .run(creation.request.operationId, creation.sessionId, encode(SessionCreation, creation));
    holdProvisioning(db, creation.workspaceId);
  });
}

/** The one creation that replaces a deleted sandbox, so retries share it. */
export function readReplacement(db: StateDb, oldWorkspaceId: string): SessionCreation | undefined {
  const row = db.sql
    .query<{ record: string }, [string]>('SELECT record FROM replacements WHERE old_workspace_id = ?')
    .get(oldWorkspaceId);

  return row ? decode(SessionCreation, row.record) : undefined;
}

export function writeReplacement(db: StateDb, oldWorkspaceId: string, creation: SessionCreation) {
  db.transaction(() => {
    db.sql
      .query('INSERT INTO replacements (old_workspace_id, record) VALUES (?, ?)')
      .run(oldWorkspaceId, encode(SessionCreation, creation));
    holdProvisioning(db, creation.workspaceId);
  });
}

/** Whether the workspace still holds a slot without a sandbox row. A hold past its day must be won again. */
export function holdsProvisioning(db: StateDb, workspaceId: string): boolean {
  return (
    db.sql
      .query('SELECT 1 FROM provisioning WHERE workspace_id = ? AND since > ?')
      .get(workspaceId, Date.now() - PROVISIONING_MS) !== null
  );
}

export function holdProvisioning(db: StateDb, workspaceId: string) {
  db.sql.query('INSERT OR REPLACE INTO provisioning (workspace_id, since) VALUES (?, ?)').run(workspaceId, Date.now());
}

/** For a creation that is known to have made nothing, or whose sandbox has its row now. */
export function releaseProvisioning(db: StateDb, workspaceId: string) {
  db.sql.query('DELETE FROM provisioning WHERE workspace_id = ?').run(workspaceId);
}

export function readWorkspace(db: StateDb, id: string): WorkspaceEntry | undefined {
  const row = db.sql.query<{ record: string }, [string]>('SELECT record FROM workspaces WHERE id = ?').get(id);

  return row ? decode(WorkspaceEntry, row.record) : undefined;
}

export function writeWorkspace(db: StateDb, workspace: WorkspaceEntry) {
  db.sql
    .query(
      `INSERT INTO workspaces (id, record) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET record = excluded.record`,
    )
    .run(workspace.id, encode(WorkspaceEntry, workspace));
}

/** Changes one sandbox's row as one write. A deleted one never comes back. */
export function changeWorkspace(db: StateDb, id: string, change: (entry: WorkspaceEntry) => WorkspaceEntry) {
  db.transaction(() => {
    const current = readWorkspace(db, id);

    if (!current) throw new Error('Workspace not found');
    const next = change(current);

    if (current.state !== 'deleted' || next.state === 'deleted') writeWorkspace(db, next);
  });
}

export function listWorkspaces(db: StateDb): WorkspaceEntry[] {
  return db.sql
    .query<{ record: string }, []>('SELECT record FROM workspaces ORDER BY id')
    .all()
    .map(({ record }) => decode(WorkspaceEntry, record));
}

/** Whether any workspace, deleted ones included, has this sandbox. */
export const knownSandbox = (db: StateDb, sandboxId: string): boolean =>
  db.sql.query('SELECT 1 FROM workspaces WHERE sandbox_id = ?').get(sandboxId) !== null;

/**
 * A new sandbox's first row, which takes over the slot its creation held. One made for a session deleted meanwhile (a
 * replacement that raced the deletion) is written delete-pending, and the next sweep deletes it.
 */
export function adoptWorkspace(db: StateDb, workspace: WorkspaceEntry) {
  db.transaction(() => {
    const deleted = sessionCreation(db, workspace.sessionId) === undefined;
    writeWorkspace(db, deleted ? { ...workspace, state: 'deleted', deletePending: true } : workspace);
    releaseProvisioning(db, workspace.id);
  });
}

/** Hands a deleted session's sandboxes to the sweep, and makes sure no retry brings the session back. */
export function releaseSession(db: StateDb, sessionId: string) {
  db.transaction(() => {
    db.sql
      .query('UPDATE creations SET deleted_at = ? WHERE session_id = ? AND deleted_at IS NULL')
      .run(new Date().toISOString(), sessionId);

    for (const entry of listWorkspaces(db)) {
      if (entry.sessionId === sessionId && entry.state !== 'deleted')
        writeWorkspace(db, { ...entry, state: 'deleted', deletePending: true });
    }
  });
}

/** Sandboxes that run or are being created. Stored state only, so it costs no provider call. */
export function runningCount(db: StateDb, except = ''): number {
  const row = db.sql
    .query<{ running: number }, [string, number]>(
      `SELECT (SELECT count(*) FROM workspaces WHERE state = 'running' AND id <> ?)
            + (SELECT count(*) FROM provisioning WHERE since > ?) AS running`,
    )
    .get(except, Date.now() - PROVISIONING_MS);

  return row?.running ?? 0;
}
