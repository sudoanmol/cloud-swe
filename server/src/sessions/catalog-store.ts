/**
 * Path: server/src/sessions/catalog-store.ts
 * Used by: server/src/sessions/{catalog,create,deletion,workspace-lifecycle}.ts.
 * Purpose: The Catalog DO's storage keys and their parsing, in one place.
 */

import {
  SessionCreation,
  SessionListPosition,
  StoredSessionDeletion,
  StoredSessionSummary,
  summaryView,
  WorkspaceEntry,
} from '@cloud-swe/protocol/storage';

import { type KvReader as Reader, type KvWriter, listParsed, readParsed, reading } from '../storage.ts';
import { FIRST_CONVERSATION } from './pi.ts';

type Writer = Pick<DurableObjectStorage, 'put'>;

const workspaceKey = (workspaceId: string) => `workspace:${workspaceId}`;

// Marks a creation that may have a sandbox but no workspace entry yet; its value is when it started holding a slot.
const provisioningKey = (workspaceId: string) => `provisioning:${workspaceId}`;

// After a day, a creation that never got a workspace entry no longer holds a slot: any sandbox it made has long since
// paused at its first deadline, and a paused E2B sandbox doesn't run.
const PROVISIONING_MS = 24 * 60 * 60 * 1000;

/**
 * This Catalog's own random ID, made on first use. Every sandbox it creates is stamped with it, and the orphan sweep
 * only ever considers sandboxes that carry it, so production, local dev and test runs never touch each other's.
 */
export async function catalogId(storage: Pick<DurableObjectStorage, 'transaction'>): Promise<string> {
  return storage.transaction(async (tx) => {
    const stored = await tx.get<string>('catalog-id');

    if (stored) return stored;
    const id = crypto.randomUUID();
    await tx.put('catalog-id', id);

    return id;
  });
}

export async function readCreation(storage: Reader, operationId: string): Promise<SessionCreation | undefined> {
  return readParsed(storage, `operation:${operationId}`, SessionCreation);
}

/** The intent and its provisioning marker commit together, so the concurrency cap sees a sandbox about to exist. */
export async function writeCreation(storage: Writer, creation: SessionCreation) {
  await storage.put({
    [`operation:${creation.request.operationId}`]: creation,
    [provisioningKey(creation.workspaceId)]: Date.parse(creation.createdAt),
  });
}

const holdsSlot = (at: number | undefined) => at !== undefined && Date.now() - at < PROVISIONING_MS;

/** Whether the creation still holds a slot. A marker past its day holds none, so a retry must win one again. */
export async function holdsProvisioning(storage: Reader, workspaceId: string) {
  return holdsSlot(await storage.get<number>(provisioningKey(workspaceId)));
}

export async function holdProvisioning(storage: KvWriter, workspaceId: string) {
  await storage.put(provisioningKey(workspaceId), Date.now());
}

/** For a creation that is known to have made nothing, so it no longer holds a slot. */
export async function releaseProvisioning(storage: Pick<DurableObjectStorage, 'delete'>, workspaceId: string) {
  await storage.delete(provisioningKey(workspaceId));
}

async function provisioningCount(storage: Pick<DurableObjectStorage, 'list'>): Promise<number> {
  const markers = await storage.list<number>({ prefix: provisioningKey('') });

  return [...markers.values()].filter(holdsSlot).length;
}

/** The one sandbox that replaces a deleted workspace, keyed by the workspace it replaces so retries share it. */
export async function readReplacement(storage: Reader, oldWorkspaceId: string): Promise<SessionCreation | undefined> {
  return readParsed(storage, `replacement:${oldWorkspaceId}`, SessionCreation);
}

export async function writeReplacement(storage: Writer, oldWorkspaceId: string, creation: SessionCreation) {
  await storage.put({
    [`replacement:${oldWorkspaceId}`]: creation,
    [provisioningKey(creation.workspaceId)]: Date.parse(creation.createdAt),
  });
}

export async function readWorkspace(storage: Reader, workspaceId: string): Promise<WorkspaceEntry | undefined> {
  return readParsed(storage, workspaceKey(workspaceId), WorkspaceEntry);
}

export async function writeWorkspace(storage: KvWriter, workspace: WorkspaceEntry) {
  await storage.put(workspaceKey(workspace.id), workspace);
}

export async function listWorkspaces(storage: Pick<DurableObjectStorage, 'list'>): Promise<WorkspaceEntry[]> {
  return listParsed(storage, workspaceKey(''), WorkspaceEntry);
}

/**
 * The first entry replaces the provisioning marker in one transaction. A sandbox made for a session deleted meanwhile
 * (a replacement that raced the deletion) is written delete-pending, and the sweep is woken to delete it.
 */
export async function adoptWorkspace(storage: DurableObjectStorage, workspace: WorkspaceEntry) {
  const orphaned = await storage.transaction(async (tx) => {
    const deleted = await isDeleted(tx, workspace.sessionId);

    await writeWorkspace(tx, deleted ? { ...workspace, state: 'deleted', deletePending: true } : workspace);
    await tx.delete(provisioningKey(workspace.id));

    return deleted;
  });

  if (orphaned) await wakeBy(storage, Date.now());
}

/** Sets the alarm for `at` unless it is already set to go off sooner. */
export async function wakeBy(storage: Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm'>, at: number) {
  const current = await storage.getAlarm();

  if (current === null || current > at) await storage.setAlarm(at);
}

const deletionKey = (sessionId: string) => `deleted:${sessionId}`;

/** Whether the session is being or has been deleted: its tombstone exists. */
export async function isDeleted(storage: Reader, sessionId: string) {
  return (await storage.get(deletionKey(sessionId))) !== undefined;
}

export async function writeDeletion(storage: KvWriter, deletion: StoredSessionDeletion) {
  await storage.put(deletionKey(deletion.sessionId), deletion);
}

/** Every tombstone, finished or not. */
export async function listDeletions(storage: Pick<DurableObjectStorage, 'list'>): Promise<StoredSessionDeletion[]> {
  return listParsed(storage, deletionKey(''), StoredSessionDeletion);
}

/** The creation that made a session; its template is reused for a replacement sandbox. */
export async function readSessionCreation(storage: Reader, sessionId: string): Promise<SessionCreation | undefined> {
  return readParsed(storage, `id:${sessionId}`, SessionCreation);
}

const summaryKey = (sessionId: string) => `summary:${sessionId}`;

/** Which list a row is in: the main one, or the archived one. */
export type SessionList = 'activity' | 'archived';

// The order key, listed in reverse: the main list by newest `updatedAt`, the archived one by newest `archivedAt`, then
// by ID. An archived session is only in the archived list.
const listKey = (row: StoredSessionSummary) =>
  row.archivedAt === null
    ? `activity:${row.updatedAt}:${row.sessionId}`
    : `archived:${row.archivedAt}:${row.sessionId}`;

/**
 * Moves a session's list row to its new order key in one transaction. `summary:<id>` holds the row's current key, so
 * the old one is found without the session saying what it last wrote.
 */
async function putSummary(tx: DurableObjectTransaction, row: StoredSessionSummary) {
  const before = await tx.get<string>(summaryKey(row.sessionId));
  const key = listKey(row);

  if (before !== undefined && before !== key) await tx.delete(before);
  await tx.put({ [key]: row, [summaryKey(row.sessionId)]: key });
}

/** A deleted session's row is dropped, so a write still in flight from its Thread can't list it again. */
export async function writeSummary(storage: DurableObjectStorage, row: StoredSessionSummary) {
  await storage.transaction(async (tx) => {
    if (!(await isDeleted(tx, row.sessionId))) await putSummary(tx, row);
  });
}

/** Unlists a session and writes its tombstone, in one transaction. A session already tombstoned keeps its own. */
export async function tombstone(storage: DurableObjectStorage, sessionId: string) {
  await storage.transaction(async (tx) => {
    if (await isDeleted(tx, sessionId)) return;
    const key = await tx.get<string>(summaryKey(sessionId));

    if (key !== undefined) await tx.delete([key, summaryKey(sessionId)]);
    const requestedAt = new Date().toISOString();

    await writeDeletion(
      tx,
      StoredSessionDeletion.parse({ sessionId, requestedAt, tornDownAt: null, completedAt: null }),
    );
  });
}

/**
 * Moves an archived row the session's Thread says is stale to where its `archivedAt` puts it, unless the Thread's own
 * write already moved it.
 */
export async function refile(storage: DurableObjectStorage, stale: StoredSessionSummary, archivedAt: string | null) {
  await storage.transaction(async (tx) => {
    if ((await tx.get(summaryKey(stale.sessionId))) === listKey(stale)) await putSummary(tx, { ...stale, archivedAt });
  });
}

/** Archived list rows, oldest `archivedAt` first. */
export async function archivedRows(storage: Pick<DurableObjectStorage, 'list'>) {
  const rows = await storage.list({ prefix: 'archived:' });

  return [...rows.values()].flatMap((raw) => {
    const row = reading(StoredSessionSummary).safeParse(raw);

    return row.success ? [row.data] : [];
  });
}

/**
 * The lookup row, and the session's first list row unless the session already wrote a newer one. One transaction, so a
 * session that exists is listed.
 */
export async function indexSession(
  storage: DurableObjectStorage,
  creation: SessionCreation,
  row: StoredSessionSummary,
) {
  await storage.transaction(async (tx) => {
    await tx.put(`id:${creation.sessionId}`, creation);

    if ((await tx.get(summaryKey(row.sessionId))) === undefined && !(await isDeleted(tx, row.sessionId)))
      await putSummary(tx, row);
  });
}

/**
 * Sessions created before list rows existed have a `session:<createdAt>:<id>` index row and no summary. Each gets the
 * row the Catalog can derive (idle, untitled, last active at creation) and loses the old index row; the session writes
 * its real row the next time it starts. Runs when the Catalog starts, and finds nothing once done.
 */
export async function fillSummaries(storage: DurableObjectStorage) {
  for (const key of (await storage.list({ prefix: 'session:' })).keys()) {
    const createdAt = key.slice('session:'.length, key.lastIndexOf(':'));

    const row = StoredSessionSummary.safeParse({
      sessionId: key.slice(key.lastIndexOf(':') + 1),
      activeConversationId: FIRST_CONVERSATION,
      title: null,
      preview: null,
      run: { kind: 'idle' },
      openRequests: 0,
      baseRepo: null,
      archivedAt: null,
      createdAt,
      updatedAt: createdAt,
    });

    // A key that isn't in the old format is left as it is rather than guessed at.
    if (!SessionListPosition.safeParse(key).success || !row.success) continue;

    await storage.transaction(async (tx) => {
      if ((await tx.get(summaryKey(row.data.sessionId))) === undefined) await putSummary(tx, row.data);
      await tx.delete(key);
    });
  }
}

/**
 * A page of one list's rows, newest first. `before` is the order key a previous page ended on. A row that no longer
 * parses is left out, and the cursor is still the key of the last row read.
 */
export async function listSummaries(
  storage: Pick<DurableObjectStorage, 'list'>,
  list: SessionList,
  before: string | undefined,
  limit: number,
) {
  const rows = await storage.list({ prefix: `${list}:`, end: before, reverse: true, limit: limit + 1 });
  const page = [...rows].slice(0, limit);

  return {
    sessions: page.flatMap(([, raw]) => {
      const row = reading(StoredSessionSummary).safeParse(raw);

      return row.success ? [summaryView(row.data)] : [];
    }),
    next: rows.size > limit ? page.at(-1)?.[0] : undefined,
  };
}

/** Every list row of the account, main and archived, as the list shows them. A row that no longer parses is left out. */
export async function allSummaries(storage: Pick<DurableObjectStorage, 'list'>) {
  const lists = await Promise.all(['activity:', 'archived:'].map((prefix) => storage.list({ prefix })));

  return lists.flatMap((rows) =>
    [...rows.values()].flatMap((raw) => {
      const row = reading(StoredSessionSummary).safeParse(raw);

      return row.success ? [summaryView(row.data)] : [];
    }),
  );
}

/** Sandboxes that run or are being created. Stored state only, so it costs no provider call. */
export async function runningCount(storage: Pick<DurableObjectStorage, 'list'>, except?: string): Promise<number> {
  const entries = await listWorkspaces(storage);

  return (
    entries.filter((entry) => entry.state === 'running' && entry.id !== except).length +
    (await provisioningCount(storage))
  );
}
