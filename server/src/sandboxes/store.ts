import {
  ModelProvider,
  OperationId,
  SessionId,
  TemplateName,
  ThinkingEffort,
  Timestamp,
  WorkspaceId,
} from '@cloud-swe/protocol';
import { EnvironmentName } from '@cloud-swe/protocol/environments';
import { BranchName } from '@cloud-swe/protocol/git';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';

const Model = z.object({ provider: ModelProvider, id: z.string() });

// A creation's model with the effort it asked for, or (as granted) the effort the session starts with.
const RequestedModel = Model.extend({ effort: ThinkingEffort.optional() });
const GrantedModel = Model.extend({ effort: ThinkingEffort });
export const WorkspaceProvider = z.enum(['docker', 'e2b', 'vm', 'boat']);

export type WorkspaceProvider = z.infer<typeof WorkspaceProvider>;

/**
 * Whether the provider says itself if there is room for a sandbox, and gives keys at once also to one that sleeps. For the
 * others the server counts (MAX_SANDBOXES).
 */
export const hasOwnLimits = (provider: WorkspaceProvider): boolean => provider === 'vm' || provider === 'boat';

export const SessionCreation = z.object({
  // What the client sent, so a retry with another body under the same operation ID is told apart.
  request: z.object({
    operationId: OperationId,
    template: TemplateName.optional(),
    environment: EnvironmentName.optional(),
    repo: z.object({ url: z.string(), branch: BranchName.optional() }).optional(),
    model: RequestedModel.optional(),
  }),
  // What the session got: the request's template, model and effort, or the server's defaults for those it left out.
  template: TemplateName,
  model: GrantedModel,
  sessionId: SessionId,
  workspaceId: WorkspaceId,
  createdAt: Timestamp,
});

export type SessionCreation = z.infer<typeof SessionCreation>;

// A session's sandbox: the provider it was made at, that provider's own ID for it, and what was last observed. `running`
// counts toward MAX_SANDBOXES.
export const WorkspaceEntry = z.object({
  id: WorkspaceId,
  sessionId: SessionId,
  provider: WorkspaceProvider,
  sandboxId: z.string().min(1).max(128),
  // `deleting` is written before the provider is asked, so a message arriving meanwhile gets a replacement, and stays
  // until the provider confirms.
  state: z.enum(['running', 'stopped', 'deleting', 'deleted']),
  lastActiveAt: Timestamp,
});

export type WorkspaceEntry = z.infer<typeof WorkspaceEntry>;

/** Whether the sandbox is gone for good, or about to be: nothing may use it again. */
export const isGone = ({ state }: Pick<WorkspaceEntry, 'state'>): boolean =>
  state === 'deleting' || state === 'deleted';

// After a day, a creation that never got a sandbox row no longer holds a slot: any sandbox it made has long since
// paused at its first deadline, and a paused E2B sandbox doesn't run.
const PROVISIONING_MS = 24 * 60 * 60 * 1000;

const INSTALLATION_ID = 'installation-id';

/**
 * This installation's own random ID, made on first use. Every sandbox it creates is stamped with it, and the orphan
 * sweep only ever considers sandboxes that carry it, so production, local dev and test runs never touch each other's.
 */
export function installationId(db: StateDb): string {
  return db.transaction(() => {
    const stored = db.value(INSTALLATION_ID);

    if (stored) return new TextDecoder().decode(stored);
    const id = crypto.randomUUID();
    db.setValue(INSTALLATION_ID, new TextEncoder().encode(id));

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
  return db.record(
    SessionCreation,
    'SELECT record FROM creations WHERE session_id = ? AND deleted_at IS NULL',
    sessionId,
  );
}

/**
 * Called inside the admission's transaction, as `writeReplacement` is, so the cap sees a sandbox about to exist: at
 * `provider`, or none.
 */
export function writeCreation(db: StateDb, creation: SessionCreation, provider: WorkspaceProvider | null) {
  db.sql
    .query('INSERT INTO creations (operation_id, session_id, record) VALUES (?, ?, ?)')
    .run(creation.request.operationId, creation.sessionId, encode(SessionCreation, creation));
  if (provider) holdProvisioning(db, creation.workspaceId, provider);
}

/**
 * The first sandboxes a stop of the server cut short: the chat is there, its sandbox has no row, and nothing proved that
 * none was made. A creation without its chat is finished by the client, which got no answer.
 */
export const unfinishedCreations = (db: StateDb): SessionCreation[] =>
  db.records(
    SessionCreation,
    `SELECT creations.record FROM provisioning
     JOIN creations ON creations.record ->> '$.workspaceId' = provisioning.workspace_id
     JOIN sessions ON sessions.id = creations.session_id
     WHERE creations.deleted_at IS NULL AND provisioning.since > ?`,
    Date.now() - PROVISIONING_MS,
  );

/** The sandboxes, first ones and replacements, that may have been asked for with no answer yet: each holds a slot. */
export const unanswered = (db: StateDb): string[] =>
  db.sql
    .query<{ workspace_id: string }, [number]>('SELECT workspace_id FROM provisioning WHERE since > ?')
    .all(Date.now() - PROVISIONING_MS)
    .map(({ workspace_id }) => workspace_id);

/** The one creation that replaces a deleted sandbox, so retries share it. */
export function readReplacement(db: StateDb, oldWorkspaceId: string): SessionCreation | undefined {
  return db.record(SessionCreation, 'SELECT record FROM replacements WHERE old_workspace_id = ?', oldWorkspaceId);
}

export function writeReplacement(
  db: StateDb,
  oldWorkspaceId: string,
  creation: SessionCreation,
  provider: WorkspaceProvider,
) {
  db.sql
    .query('INSERT INTO replacements (old_workspace_id, record) VALUES (?, ?)')
    .run(oldWorkspaceId, encode(SessionCreation, creation));
  holdProvisioning(db, creation.workspaceId, provider);
}

/** Where a sandbox was asked for that has no row yet, and since when. */
export type Hold = { provider: WorkspaceProvider; since: number };

/** The workspace's hold on a slot: its sandbox may be there already. One past its day must be won again. */
export function heldProvisioning(db: StateDb, workspaceId: string): Hold | undefined {
  const row = db.sql
    .query<{ provider: string; since: number }, [string, number]>(
      'SELECT provider, since FROM provisioning WHERE workspace_id = ? AND since > ?',
    )
    .get(workspaceId, Date.now() - PROVISIONING_MS);

  return row ? { provider: WorkspaceProvider.parse(row.provider), since: row.since } : undefined;
}

export function holdProvisioning(db: StateDb, workspaceId: string, provider: WorkspaceProvider): Hold {
  const since = Date.now();
  db.sql
    .query('INSERT OR REPLACE INTO provisioning (workspace_id, since, provider) VALUES (?, ?, ?)')
    .run(workspaceId, since, provider);

  return { provider, since };
}

/** For a creation that is known to have made nothing, or whose sandbox has its row now. */
export function releaseProvisioning(db: StateDb, workspaceId: string) {
  db.sql.query('DELETE FROM provisioning WHERE workspace_id = ?').run(workspaceId);
}

export function readWorkspace(db: StateDb, id: string): WorkspaceEntry | undefined {
  return db.record(WorkspaceEntry, 'SELECT record FROM workspaces WHERE id = ?', id);
}

export function writeWorkspace(db: StateDb, workspace: WorkspaceEntry) {
  db.sql
    .query(
      `INSERT INTO workspaces (id, record) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET record = excluded.record`,
    )
    .run(workspace.id, encode(WorkspaceEntry, workspace));
}

/** Changes one sandbox's row as one write. One that is gone never comes back. */
export function changeWorkspace(db: StateDb, id: string, change: (entry: WorkspaceEntry) => WorkspaceEntry) {
  db.transaction(() => {
    const current = readWorkspace(db, id);

    if (!current) throw new Error('Workspace not found');
    const next = change(current);

    if (!isGone(current) || next.state === 'deleted') writeWorkspace(db, next);
  });
}

export function listWorkspaces(db: StateDb): WorkspaceEntry[] {
  return db.records(WorkspaceEntry, 'SELECT record FROM workspaces ORDER BY id');
}

/** Whether any workspace, deleted ones included, has this sandbox. */
export const knownSandbox = (db: StateDb, sandboxId: string): boolean =>
  db.sql.query('SELECT 1 FROM workspaces WHERE sandbox_id = ?').get(sandboxId) !== null;

/**
 * A new sandbox's first row, which takes over the slot its creation held. One made for a session deleted meanwhile is
 * written as `deleting`, and the next sweep deletes it.
 */
export function adoptWorkspace(db: StateDb, workspace: WorkspaceEntry) {
  db.transaction(() => {
    const deleted = sessionCreation(db, workspace.sessionId) === undefined;
    writeWorkspace(db, deleted ? { ...workspace, state: 'deleting' } : workspace);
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
      if (entry.sessionId === sessionId && !isGone(entry)) writeWorkspace(db, { ...entry, state: 'deleting' });
    }
  });
}

/**
 * Sandboxes that run or are being created, but for those of a provider with limits of its own (`hasOwnLimits`). Stored state only,
 * so it costs no provider call.
 */
export function runningCount(db: StateDb, except = ''): number {
  const row = db.sql
    .query<{ running: number }, [string, number]>(
      `SELECT (SELECT count(*) FROM workspaces WHERE state = 'running' AND id <> ? AND record ->> 'provider' NOT IN ('vm', 'boat'))
            + (SELECT count(*) FROM provisioning WHERE since > ? AND provider NOT IN ('vm', 'boat')) AS running`,
    )
    .get(except, Date.now() - PROVISIONING_MS);

  return row?.running ?? 0;
}
