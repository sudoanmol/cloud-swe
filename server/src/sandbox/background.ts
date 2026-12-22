/**
 * Path: server/src/sandbox/background.ts
 * Used by: server/src/sandbox/command-lifecycle.ts, server/src/sessions/{background,keep-alive,projection,workspace-ready}.ts, server/src/tools/background.ts.
 * Purpose: Background commands: the agent's commands that outlive their tool call. Their record, start, refresh from the sandbox, stop and end, with no job of their own: whoever looks refreshes them.
 */

import { BACKGROUND_LIMITS, BackgroundCommand } from '@cloud-swe/protocol/background';
import { StoredBackgroundCommand, type WorkspaceRecord } from '@cloud-swe/protocol/storage';
import type { ShellInput, ShellProgress } from '@cloud-swe/protocol/tools';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { Effect, Schedule } from 'effect';

import { decode, encode } from '../db/state.ts';
import { deterministicUuid } from '../ids.ts';
import type { SessionStore } from '../session-store.ts';
import { timingSettings } from '../workspaces/settings.ts';
import {
  advance,
  isOpenRecord,
  judge,
  nextBeat,
  type OpenRecord,
  type ProgressLimits,
  readProgress,
  sandboxDeleted,
  silentReason,
  stoppingLimits,
  watchingLimits,
  writeCancelMarker,
} from './command-records.ts';
import type { ToolHost } from './host.ts';
import { dispatchRemoteCommand } from './remote.ts';
import { supervisorCommand } from './runner.ts';
import { syncSandbox } from './sync.ts';

type Row = StoredBackgroundCommand;

type OpenRow = Row & { record: OpenRecord };

const deletedSandboxReason = 'The sandbox was deleted, which ended this command; it was not restarted';

const unconfirmedReason = "Its start couldn't be confirmed, so it may not have run; it was not retried";

const notStartedReason = 'Cancelled before it started';

const isOpenRow = (row: Row): row is OpenRow => isOpenRecord(row.record);

const iso = (ms: number) => new Date(ms).toISOString();

export function readBackground(store: SessionStore, id: string): Row | undefined {
  const row = store.db.sql
    .query<{ record: string }, [string, string]>(
      'SELECT record FROM background_commands WHERE session_id = ? AND id = ?',
    )
    .get(store.id, id);

  return row ? decode(StoredBackgroundCommand, row.record) : undefined;
}

function saveBackground(store: SessionStore, row: Row) {
  store.db.sql
    .query(
      `INSERT INTO background_commands (session_id, id, record) VALUES (?, ?, ?)
       ON CONFLICT (session_id, id) DO UPDATE SET record = excluded.record`,
    )
    .run(store.id, row.id, encode(StoredBackgroundCommand, row));
}

/** Every background command the session keeps, newest start first. */
export const listBackground = (store: SessionStore): Row[] =>
  store.db.sql
    .query<{ record: string }, [string]>('SELECT record FROM background_commands WHERE session_id = ?')
    .all(store.id)
    .map(({ record }) => decode(StoredBackgroundCommand, record))
    .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));

const preview = (command: string) =>
  command.length <= BACKGROUND_LIMITS.commandPreview
    ? command
    : `${command.slice(0, BACKGROUND_LIMITS.commandPreview - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;

/** The public shape of a stored command; a stored-only field never reaches a client. */
export function backgroundCommandView(row: Row): BackgroundCommand {
  const { id, cwd, conversationId, startedAt, checkedAt, record } = row;
  const common = { id, command: preview(row.command), cwd, conversationId, startedAt, checkedAt };
  const endedAt = row.endedAt ?? checkedAt ?? startedAt;

  switch (record.kind) {
    case 'prepared':
      return BackgroundCommand.parse({ ...common, state: 'starting' });
    case 'running':
    case 'uncertain':
      return BackgroundCommand.parse({ ...common, state: 'running', stopping: record.cancelRequested });
    case 'exited': {
      const stopped = record.termination === 'cancelled';

      return BackgroundCommand.parse({
        ...common,
        state: 'exited',
        exitCode: record.exitCode,
        termination: stopped ? 'stopped' : record.termination,
        stoppedBy: stopped ? row.stoppedBy : null,
        endedAt,
      });
    }

    case 'lost':
    case 'not_started':
      return BackgroundCommand.parse({ ...common, state: 'lost', reason: record.reason, endedAt });
  }
}

/** The commands that were running in the sandbox `workspaceId`, which its deletion ends or ended. */
export const backgroundOfDeletedSandbox = (store: SessionStore, workspaceId: string) =>
  listBackground(store).filter(
    (row) =>
      row.record.identity.workspaceId === workspaceId &&
      (isOpenRow(row) || (row.record.kind === 'lost' && row.record.reason === deletedSandboxReason)),
  );

const listOpenBackground = (store: SessionStore): OpenRow[] => listBackground(store).filter(isOpenRow);

export const backgroundProjection = (store: SessionStore): BackgroundCommand[] =>
  listBackground(store).map(backgroundCommandView);

/** Keeps the newest ended commands, so the list `Session` carries stays bounded. */
function prune(store: SessionStore) {
  const ended = listBackground(store).filter((row) => !isOpenRow(row));
  const byEnd = ended.toSorted((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? '') || b.id.localeCompare(a.id));

  for (const { id } of byEnd.slice(BACKGROUND_LIMITS.ended))
    store.db.sql.query('DELETE FROM background_commands WHERE session_id = ? AND id = ?').run(store.id, id);
}

/** Changes an open command as one write. An ended or missing one is returned as it is: an end is final. */
function update({ store }: Pick<ToolHost, 'store'>, id: string, change: (current: OpenRow) => Row): Row | undefined {
  return store.transaction(() => {
    const current = readBackground(store, id);

    if (!current || !isOpenRow(current)) return current;
    const next = change(current);
    saveBackground(store, next);

    if (!isOpenRow(next)) prune(store);

    return next;
  });
}

const lost = (current: OpenRow, reason: string, now: number): Row => {
  const { identity, output, outputBytes } = current.record;

  return { ...current, record: { kind: 'lost', identity, output, outputBytes, reason }, endedAt: iso(now) };
};

const endWithSandbox = (host: Pick<ToolHost, 'store'>, id: string) =>
  update(host, id, (current) => lost(current, deletedSandboxReason, Date.now()));

export type StartResult =
  | { kind: 'started' | 'replayed'; row: Row }
  | { kind: 'limit' | 'blocked' }
  | { kind: 'not_started'; row: Row };

/**
 * Starts `input` once for this tool call. The ID comes from the call, so a replay finds the saved record and never
 * dispatches again; a start whose receipt was lost is resolved by a later refresh, never by running it twice.
 * `blocked` is asked only for a fresh start: an unresolved tool call's command refuses new commands.
 */
export async function startBackground(
  host: ToolHost,
  workspace: WorkspaceRecord,
  api: ToolExecutionApi,
  input: ShellInput,
  { signal, blocked }: { signal: AbortSignal | undefined; blocked: () => Promise<boolean> },
): Promise<StartResult> {
  const { store } = host;
  const id = await deterministicUuid(`background:${store.id}:${api.conversationId}:${api.callId}`);
  const existing = readBackground(store, id);

  if (existing) {
    const current = isOpenRow(existing)
      ? await refreshBackground(host, workspace, id).then(
          (refreshed) => refreshed.row ?? existing,
          () => existing,
        )
      : existing;

    return { kind: 'replayed', row: current };
  }

  if (await blocked()) return { kind: 'blocked' };

  // Synced before the record exists, so a slow sync never counts as the command's silence.
  const envPath = await syncSandbox(host, workspace, api);
  const now = Date.now();

  const row = StoredBackgroundCommand.parse({
    id,
    command: input.command,
    cwd: input.cwd,
    conversationId: String(api.conversationId),
    startedAt: iso(now),
    record: {
      kind: 'prepared',
      identity: { workspaceId: workspace.id, operationId: id },
      cancelRequested: false,
      heartbeat: 0,
      lastSeenAt: now,
      output: '',
      outputBytes: 0,
    },
    stoppedBy: null,
    checkedAt: null,
    endedAt: null,
  });

  // Counted and saved in one transaction, so parallel starts can't pass the limit together.
  const saved = store.transaction(() => {
    if (listOpenBackground(store).length >= BACKGROUND_LIMITS.running) return false;
    saveBackground(store, row);

    return true;
  });

  if (!saved) return { kind: 'limit' };

  if (signal?.aborted) {
    const ended = update(host, id, (current) => ({
      ...current,
      record: { kind: 'not_started', identity: current.record.identity, reason: notStartedReason },
      endedAt: iso(Date.now()),
    }));

    return { kind: 'not_started', row: ended ?? row };
  }

  try {
    await dispatchRemoteCommand(
      host.env,
      workspace,
      supervisorCommand(row.record.identity, input, envPath),
      AbortSignal.timeout(5000),
    );
  } catch {
    // A failed receipt does not mean dispatch failed. A refresh inspects this ID; the command is never sent again.
  }

  const started = await settle(
    host,
    workspace,
    id,
    watchingLimits(host.env),
    timingSettings(host.env).backgroundStartWaitMs,
    (current) => current.record.kind !== 'prepared',
  );

  return { kind: 'started', row: started ?? row };
}

type Refreshed = { row: Row | undefined; progress: ShellProgress | null; changed: boolean };

/**
 * Reads one command's progress from the sandbox and moves its record on, with the same limits as a tool call's
 * command. A failed read leaves the record alone and throws, unless the sandbox is gone, which ends it.
 */
async function refreshBackground(
  host: ToolHost,
  workspace: WorkspaceRecord,
  id: string,
  limits: ProgressLimits = watchingLimits(host.env),
): Promise<Refreshed> {
  const row = readBackground(host.store, id);

  if (!row || !isOpenRow(row)) return { row, progress: null, changed: false };
  let progress: ShellProgress | null;

  try {
    progress = await readProgress(host, workspace, row.record.identity);
  } catch (error) {
    if (!(await sandboxDeleted(host, workspace))) throw error;

    return { row: endWithSandbox(host, id), progress: null, changed: true };
  }

  // A stop asked for while the sandbox slept, or whose marker didn't arrive, is sent again until the command ends.
  if (row.record.cancelRequested && progress?.kind !== 'exited')
    await writeCancelMarker(host, workspace, row.record.identity);

  let now = Date.now();
  let verdict = judge(row.record, progress, limits, now);

  // A heartbeat newer than the last look proves the supervisor ran since then, not that it runs now: after a long gap
  // it may have died right after. The first look after a wake-up can also land before the next heartbeat. So a look
  // after a gap, or one that finds no progress, watches the heartbeat move before trusting it.
  const gap = now - Date.parse(row.checkedAt ?? row.startedAt) > watchingLimits(host.env).frozenMs;
  const unproven = verdict.kind === 'silent' || (gap && progress?.kind === 'running');

  if (unproven) {
    const moved = await nextBeat(host, workspace, row.record.identity, progress);
    now = Date.now();

    if (moved) {
      progress = moved;
      verdict = judge(row.record, moved, limits, now);
    } else {
      verdict = { kind: 'silent' };

      // A deleted sandbox answers a read as a missing file, so ask before calling the command silent.
      if (await sandboxDeleted(host, workspace))
        return { row: endWithSandbox(host, id), progress: null, changed: true };
    }
  }

  // Before giving up, stop a supervisor that is merely slow or has not started yet.
  if (verdict.kind === 'silent') await writeCancelMarker(host, workspace, row.record.identity);

  // Judged from the row read above; a refresh running alongside may have saved newer progress since.
  const next = update(host, id, (current) => {
    const checked = { ...current, checkedAt: iso(now) };

    switch (verdict.kind) {
      case 'waiting':
        return checked;
      case 'silent':
        return lost(checked, current.record.kind === 'prepared' ? unconfirmedReason : silentReason, now);
      case 'advanced': {
        const { progress: seen } = verdict;

        // Never move the heartbeat or the output back to an older read.
        if (seen.kind === 'running' && current.record.kind === 'running' && seen.heartbeat < current.record.heartbeat)
          return checked;
        const record = advance(current.record, seen, now);

        return { ...checked, record, endedAt: isOpenRecord(record) ? null : iso(now) };
      }
    }
  });

  return { row: next, progress, changed: next?.record.kind !== row.record.kind };
}

/** Refreshes until `done`, the command ends, or `ms` pass. A failed read is retried until then. */
function settle(
  host: ToolHost,
  workspace: WorkspaceRecord,
  id: string,
  limits: ProgressLimits,
  ms: number,
  done: (row: Row) => boolean = () => false,
): Promise<Row | undefined> {
  return Effect.tryPromise(() => refreshBackground(host, workspace, id, limits)).pipe(
    Effect.map(({ row }) => row),
    Effect.catch(() => Effect.sync(() => readBackground(host.store, id))),
    Effect.repeat({
      until: (row) => !row || !isOpenRow(row) || done(row),
      schedule: Schedule.upTo(Schedule.spaced('100 millis'), { duration: ms }),
    }),
    Effect.runPromise,
  );
}

export type Output = { row: Row; live: boolean; window: string; outputBytes: number };

/**
 * A command's newest output. With `workspace`, a sandbox known to be running, it is read live: the supervisor's last
 * 64 KB, refreshing the record on the way. Otherwise, or when that read fails, it is the last 8 KB the record saved.
 */
export async function backgroundOutput(
  host: ToolHost,
  workspace: WorkspaceRecord | undefined,
  id: string,
): Promise<Output | undefined> {
  const row = readBackground(host.store, id);

  if (!row) return undefined;

  // An ended command from a replaced sandbox has no files in this one.
  if (workspace && row.record.identity.workspaceId === workspace.id) {
    const live = await (
      isOpenRow(row)
        ? refreshBackground(host, workspace, id)
        : readProgress(host, workspace, row.record.identity).then((progress) => ({ row, progress }))
    ).catch(() => undefined);

    if (live?.row && live.progress)
      return { row: live.row, live: true, window: live.progress.output, outputBytes: live.progress.outputBytes };
  }

  const current = readBackground(host.store, id) ?? row;
  const saved = 'output' in current.record ? current.record : { output: '', outputBytes: 0 };

  return { row: current, live: false, window: saved.output, outputBytes: saved.outputBytes };
}

/** Refreshes every open command, as a keep-alive tick does. Returns whether any changed state. */
export async function refreshOpenBackground(host: ToolHost, workspace: WorkspaceRecord): Promise<boolean> {
  const open = listOpenBackground(host.store);

  const changed = await Promise.all(
    open.map((row) =>
      refreshBackground(host, workspace, row.id).then(
        (refreshed) => refreshed.changed,
        () => false,
      ),
    ),
  );

  return changed.includes(true);
}

/**
 * Marks a stop without touching the sandbox. Every later refresh sends the cancel marker until the command ends, so a
 * stop asked for while the sandbox sleeps happens at the first look after it wakes.
 */
export const requestStop = (host: ToolHost, id: string, by: 'agent' | 'user') =>
  update(host, id, (current) => ({
    ...current,
    stoppedBy: current.stoppedBy ?? by,
    record: { ...current.record, cancelRequested: true },
  }));

/** How long a stop waits to be confirmed: the stop limit, and a moment for the supervisor's last save. */
export const stopWaitMs = (env: ToolHost['env']) => stoppingLimits(env).frozenMs + 3_000;

/**
 * Stops a command now: marks the stop, writes its cancel marker, and waits up to 8 seconds for the supervisor to
 * confirm. The supervisor signals the whole process group. An unconfirmed stop stays `running`, and a later refresh
 * finishes it.
 */
export async function stopBackground(
  host: ToolHost,
  workspace: WorkspaceRecord,
  id: string,
  by: 'agent' | 'user',
): Promise<Row | undefined> {
  const marked = requestStop(host, id, by);

  if (!marked || !isOpenRow(marked)) return marked;

  try {
    await writeCancelMarker(host, workspace, marked.record.identity);
  } catch {
    // Marked: the next refresh sends the marker again.
    return marked;
  }

  return settle(host, workspace, id, stoppingLimits(host.env), stopWaitMs(host.env));
}

/** The sandbox was deleted or replaced, so every open command's process is gone. They end now, truthfully. */
export function endBackgroundOfDeletedSandbox(host: Pick<ToolHost, 'store'>): boolean {
  const open = listOpenBackground(host.store);

  for (const { id } of open) endWithSandbox(host, id);

  return open.length > 0;
}
