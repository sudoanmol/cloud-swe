import { Timestamp } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS, BackgroundCommand } from '@cloud-swe/protocol/background';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { Effect, Schedule } from 'effect';
import { z } from 'zod';

import type { SessionStore } from '../core/session-store.ts';
import type { ToolHost } from '../core/tool-host.ts';
import { encode } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { cutText } from '../lib/text.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { hasUnresolvedCommands } from './interrupt.ts';
import {
  after,
  CommandRecord,
  deletedReason,
  isOpenRecord,
  look,
  lost,
  markLost,
  openCommands,
  type OpenRecord,
  type ProgressLimits,
  readProgress,
  silentReason,
  stoppingLimits,
  watchingLimits,
  writeCancelMarker,
} from './records.ts';
import { type ShellInput, type ShellProgress, supervisorCommand } from './supervisor.ts';

// A background command, with a tool call's command state machine as `record`.
export const StoredBackgroundCommand = z.object({
  id: z.uuid(),
  command: z.string(),
  cwd: z.string(),
  conversationId: z.string(),
  startedAt: Timestamp,
  record: CommandRecord,
  stoppedBy: z.enum(['agent', 'user']).nullable(),
  checkedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
});

type Row = z.infer<typeof StoredBackgroundCommand>;

type OpenRow = Row & { record: OpenRecord };

const deletedSandboxReason = 'The sandbox was deleted, which ended this command; it was not restarted';
const unconfirmedReason = "Its start couldn't be confirmed, so it may not have run; it was not retried";
const isOpenRow = (row: Row): row is OpenRow => isOpenRecord(row.record);
const iso = (ms: number) => new Date(ms).toISOString();

export function readBackground(store: SessionStore, id: string): Row | undefined {
  return store.db.record(
    StoredBackgroundCommand,
    'SELECT record FROM background_commands WHERE session_id = ? AND id = ?',
    store.id,
    id,
  );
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
  store.db
    .records(StoredBackgroundCommand, 'SELECT record FROM background_commands WHERE session_id = ?', store.id)
    .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));

const preview = (command: string) =>
  command.length <= BACKGROUND_LIMITS.commandPreview
    ? command
    : `${cutText(command, BACKGROUND_LIMITS.commandPreview - 1)}…`;

/** The public shape of a stored command; a stored-only field never reaches a client. */
export function backgroundCommandView(row: Row): BackgroundCommand {
  const { id, cwd, conversationId, startedAt, checkedAt, endedAt, record } = row;
  const common = { id, command: preview(row.command), cwd, conversationId, startedAt, checkedAt };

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

/**
 * Starts `input` once for this tool call. The ID comes from the call, so a replay finds the saved record and never
 * dispatches again; a start whose receipt was lost is resolved by a later refresh, never by running it twice.
 * `blocked` when a tool call's command is unresolved, which refuses new commands; `limit` when enough run already.
 */
export async function startBackground(
  host: ToolHost,
  sandbox: Sandbox,
  api: ToolExecutionApi,
  input: ShellInput,
  signal: AbortSignal | undefined,
): Promise<Row | 'blocked' | 'limit'> {
  const { store } = host;
  const id = deterministicUuid(`background:${store.id}:${api.conversationId}:${api.callId}`);
  const existing = readBackground(store, id);

  if (existing) {
    return isOpenRow(existing)
      ? refreshBackground(host, sandbox, id).then(
          (refreshed) => refreshed.row ?? existing,
          () => existing,
        )
      : existing;
  }

  if (await hasUnresolvedCommands(host)) return 'blocked';

  // Synced before the record exists, so a slow sync never counts as the command's silence.
  const envPath = await syncSandbox(host, sandbox, api);
  // Cancelled, or the server is stopping. With no record, the call that Pi makes again after a restart starts fresh.
  signal?.throwIfAborted();
  const now = Date.now();

  const row = StoredBackgroundCommand.parse({
    id,
    command: input.command,
    cwd: input.cwd,
    conversationId: String(api.conversationId),
    startedAt: iso(now),
    record: {
      kind: 'prepared',
      identity: { workspaceId: sandbox.id, operationId: id },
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

  if (!saved) return 'limit';

  try {
    await sandbox.dispatch(supervisorCommand(row.record.identity, input, envPath), AbortSignal.timeout(5000));
  } catch {
    // A failed receipt does not mean dispatch failed. A refresh inspects this ID; the command is never sent again.
  }

  const started = await settle(
    host,
    sandbox,
    id,
    watchingLimits(host.env),
    host.env.BACKGROUND_START_WAIT_MS,
    (current) => current.record.kind !== 'prepared',
  );

  return started ?? row;
}

type Refreshed = { row: Row | undefined; progress: ShellProgress | null; changed: boolean };

/**
 * Reads one command's progress from the sandbox and moves its record on, with the same limits as a tool call's
 * command. A failed read leaves the record alone and throws, unless the sandbox is gone, which ends it.
 */
async function refreshBackground(
  host: ToolHost,
  sandbox: Sandbox,
  id: string,
  limits: ProgressLimits = watchingLimits(host.env),
): Promise<Refreshed> {
  const row = readBackground(host.store, id);

  if (!row || !isOpenRow(row)) return { row, progress: null, changed: false };

  // A heartbeat newer than the last look proves the supervisor ran since then, not that it runs now: after a long gap
  // it may have died right after. The first look after a wake-up can also land before the next heartbeat.
  const gap = Date.now() - Date.parse(row.checkedAt ?? row.startedAt) > watchingLimits(host.env).frozenMs;
  const seen = await look(host, sandbox, row.record, limits, { prove: gap ? 'always' : 'silence' });

  // A stop asked for while the sandbox slept, or whose marker didn't arrive, is sent again until the command ends.
  if (row.record.cancelRequested && seen.verdict.kind !== 'deleted' && seen.progress?.kind !== 'exited')
    await writeCancelMarker(sandbox, row.record.identity);

  const now = Date.now();

  const next = update(host, id, (current) => {
    const silent = current.record.kind === 'prepared' ? unconfirmedReason : silentReason;
    const record = after(current.record, seen, { deleted: deletedSandboxReason, silent }, now);

    return { ...current, record, checkedAt: iso(now), endedAt: isOpenRecord(record) ? null : iso(now) };
  });

  return { row: next, progress: seen.progress, changed: next?.record.kind !== row.record.kind };
}

/** Refreshes until `done`, the command ends, or `ms` pass. A failed read is retried until then. */
function settle(
  host: ToolHost,
  sandbox: Sandbox,
  id: string,
  limits: ProgressLimits,
  ms: number,
  done: (row: Row) => boolean = () => false,
): Promise<Row | undefined> {
  return Effect.tryPromise(() => refreshBackground(host, sandbox, id, limits)).pipe(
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
 * A command's newest output. With `sandbox`, known to be running, it is read live: the supervisor's last
 * 64 KB, refreshing the record on the way. Otherwise, or when that read fails, it is the last 8 KB the record saved.
 */
export async function backgroundOutput(
  host: ToolHost,
  sandbox: Sandbox | undefined,
  id: string,
): Promise<Output | undefined> {
  const row = readBackground(host.store, id);

  if (!row) return undefined;

  // An ended command from a replaced sandbox has no files in this one.
  if (sandbox && row.record.identity.workspaceId === sandbox.id) {
    const live = await (
      isOpenRow(row)
        ? refreshBackground(host, sandbox, id)
        : readProgress(sandbox, row.record.identity).then((progress) => ({ row, progress }))
    ).catch(() => undefined);

    if (live?.row && live.progress)
      return { row: live.row, live: true, window: live.progress.output, outputBytes: live.progress.outputBytes };
  }

  const current = readBackground(host.store, id) ?? row;

  return { row: current, live: false, window: current.record.output, outputBytes: current.record.outputBytes };
}

/** Refreshes every open command, as a keep-alive tick does. Returns whether any changed state. */
export async function refreshOpenBackground(host: ToolHost, sandbox: Sandbox): Promise<boolean> {
  const open = listOpenBackground(host.store);

  const changed = await Promise.all(
    open.map((row) =>
      refreshBackground(host, sandbox, row.id).then(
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
 * Stops a command now: marks the stop, writes its cancel marker, and waits `stopWaitMs` for the supervisor to
 * confirm. The supervisor signals the whole process group. An unconfirmed stop stays `running`, and a later refresh
 * finishes it.
 */
export async function stopBackground(
  host: ToolHost,
  sandbox: Sandbox,
  id: string,
  by: 'agent' | 'user',
): Promise<Row | undefined> {
  const marked = requestStop(host, id, by);

  if (!marked || !isOpenRow(marked)) return marked;

  try {
    await writeCancelMarker(sandbox, marked.record.identity);
  } catch {
    // Marked: the next refresh sends the marker again.
    return marked;
  }

  return settle(host, sandbox, id, stoppingLimits(host.env), stopWaitMs(host.env));
}

/**
 * The sandbox was deleted or replaced, so every open command's process is gone, a tool call's included. They end now,
 * truthfully. Returns whether a background command ended, which no Pi commit reports.
 */
export function endCommandsOfDeletedSandbox(host: ToolHost): boolean {
  for (const operation of openCommands(host.store)) markLost(host, operation, deletedReason);
  const open = listOpenBackground(host.store);

  for (const { id } of open)
    update(host, id, (current) => ({
      ...current,
      record: lost(current.record, deletedSandboxReason),
      endedAt: iso(Date.now()),
    }));

  return open.length > 0;
}
