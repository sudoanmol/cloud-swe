import { BACKGROUND_LIMITS, type BackgroundCommand } from '@cloud-swe/protocol/background';
import { type Clock, type Duration, Effect, Schedule } from 'effect';

import { decode } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import { callKey, type Diagnostic } from '../harness/entries.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import type { ToolCallContext } from '../harness/tools.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import { deterministicUuid } from '../lib/ids.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import {
  backgroundCommandView,
  isOpenRow,
  listBackground,
  listOpenBackground,
  readBackground,
  type Row,
  saveBackground,
  StoredBackgroundCommand,
} from './background-store.ts';
import {
  type CommandOperation,
  isOpen,
  logCommand,
  look,
  moveCommand,
  openCommands,
  readCommand,
  readProgress,
  sandboxDeleted,
  saveCommand,
  writeCancelMarker,
} from './records.ts';
import type { Planned } from './shell-input.ts';
import {
  type CommandEvent,
  isOpenRecord,
  prepared,
  type ProgressLimits,
  stoppingLimits,
  transition,
  type Verdict,
  watchingLimits,
} from './state.ts';
import { ShellInput, type ShellProgress, supervisorCommand } from './supervisor.ts';
import { hasUnresolvedCommands } from './unresolved.ts';
import { awaitSteer, forget, nextWake, withWake } from './wakes.ts';

const iso = (ms: number) => new Date(ms).toISOString();

/** The commands that were running in the sandbox `workspaceId`, which its deletion ends or ended. */
export const backgroundOfDeletedSandbox = (store: SessionStore, workspaceId: string) =>
  listBackground(store).filter(
    (row) =>
      row.record.identity.workspaceId === workspaceId &&
      (isOpenRow(row) || (row.record.kind === 'lost' && row.record.cause === 'sandbox_deleted')),
  );

export const backgroundProjection = (store: SessionStore): BackgroundCommand[] =>
  listBackground(store).map(backgroundCommandView);

/** Keeps the newest ended commands, so the list `Session` carries stays bounded, and those the agent is still to be told of. */
function prune(store: SessionStore) {
  const ended = listBackground(store).filter((row) => !isOpenRow(row));
  const byEnd = ended.toSorted((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? '') || b.id.localeCompare(a.id));

  for (const { id } of byEnd.slice(BACKGROUND_LIMITS.ended))
    store.db.sql
      .query(
        `DELETE FROM background_commands WHERE session_id = ?1 AND id = ?2
           AND NOT EXISTS (SELECT 1 FROM thread_deliveries WHERE to_session_id = ?1 AND command_id = ?2 AND status = 'pending')`,
      )
      .run(store.id, id);
}

/**
 * Moves a command on, as one write with the message to the agent that is to be woken for it. `waiting` says that it was
 * looked at and nothing happened.
 */
function move(
  host: ToolHost,
  id: string,
  event: CommandEvent | Extract<Verdict, { kind: 'waiting' }>,
  checkedAt?: string,
): Row | undefined {
  const { store } = host;

  return store.transaction(() => {
    const current = readBackground(store, id);

    if (!current || !isOpenRow(current)) return current;
    const record = event.kind === 'waiting' ? current.record : transition(current.record, event);
    const hasEnded = !isOpenRecord(record);

    const next = withWake(host, {
      ...current,
      record,
      ...(checkedAt !== undefined && { checkedAt }),
      ...(hasEnded && { endedAt: iso(Date.now()) }),
    });

    saveBackground(store, next);

    if (hasEnded) {
      logCommand({ ...next, chat: store.id, kind: 'background' });
      prune(store);
    }

    return next;
  });
}

/**
 * Starts a command once for this tool call. The ID comes from the call, so a replay finds the saved record and never
 * dispatches again; a start whose receipt was lost is resolved by a later refresh, never by running it twice. Only the
 * first asks for a `plan`: a replay answers at once, also when the sandbox sleeps or can't be reached. `blocked` when a
 * tool call's command is unresolved, which refuses new commands; `limit` when enough run already.
 */
export async function startBackground(
  host: ToolHost,
  plan: () => Promise<Planned>,
  call: ToolCallContext,
  { wakes, warn }: { wakes: boolean; warn: (diagnostic: Diagnostic) => void },
): Promise<Row | 'blocked' | 'limit'> {
  const { store } = host;
  const id = deterministicUuid(`background:${store.id}:${callKey(call.ref)}`);
  const existing = readBackground(store, id);

  if (existing) {
    const place = isOpenRow(existing) ? store.place() : undefined;
    const { sandbox } = place ? await host.workspaces.running(place.sessionId, place.workspaceId) : {};
    if (sandbox) await refreshBackground(host, sandbox, id).catch(() => undefined);

    return readBackground(store, id) ?? existing;
  }

  if (hasUnresolvedCommands(host)) return 'blocked';
  const { sandbox, input } = await plan();

  // Synced before the record exists, so a slow sync never counts as the command's silence.
  const envPath = await syncSandbox(host, sandbox, warn);
  // Cancelled, or the server is stopping. With no record, the call that runs again after a restart starts fresh.
  call.signal.throwIfAborted();
  const now = Date.now();

  const row = StoredBackgroundCommand.parse({
    id,
    command: input.command,
    cwd: input.cwd,
    conversationId: String(call.conversationId),
    startedAt: iso(now),
    record: prepared({ workspaceId: sandbox.id, operationId: id }, now),
    checkedAt: null,
    endedAt: null,
    handedOver: false,
    wakeAt: wakes ? nextWake(host) : null,
    reader: call.ref,
  });

  // Counted and saved in one transaction, so parallel starts can't pass the limit together.
  const saved = store.transaction(() => {
    if (listOpenBackground(store).length >= BACKGROUND_LIMITS.running) return false;
    saveBackground(store, row);

    return true;
  });

  if (!saved) return 'limit';
  logCommand({ ...row, chat: store.id, run: call.runId, kind: 'background' });
  if (wakes) host.reconciler.watch();

  try {
    await sandbox.dispatch(supervisorCommand(sandbox, row.record.identity, input, envPath), timeoutSignal(5000));
  } catch {
    // A failed receipt does not mean dispatch failed. A refresh inspects this ID; the command is never sent again.
  }

  const started = await settle(host, sandbox, id, {
    limits: watchingLimits(host.env),
    ms: host.env.BACKGROUND_START_WAIT_MS,
    done: (current) => current.record.kind !== 'prepared',
  });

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
  clock?: Clock.Clock,
): Promise<Refreshed> {
  const row = readBackground(host.store, id);

  if (!row || !isOpenRow(row)) return { row, progress: null, changed: false };
  const now = () => clock?.currentTimeMillisUnsafe() ?? Date.now();

  // A heartbeat newer than the last look proves the supervisor ran since then, not that it runs now: after a long gap
  // it may have died right after. The first look after a wake-up can also land before the next heartbeat.
  const gap = now() - Date.parse(row.checkedAt ?? row.startedAt) > watchingLimits(host.env).frozenMs;
  const seen = await look(host, sandbox, row.record, limits, { prove: gap ? 'always' : 'silence', clock });

  // A stop asked for while the sandbox slept, or whose marker didn't arrive, is sent again until the command ends.
  if (row.record.stoppedBy && seen.verdict.kind !== 'sandbox_deleted' && seen.progress?.kind !== 'exited')
    await writeCancelMarker(sandbox, row.record.identity);

  const next = move(host, id, seen.verdict, iso(now()));

  return { row: next, progress: seen.progress, changed: next?.record.kind !== row.record.kind };
}

/** Refreshes until `done`, the command ends, or `ms` pass. A failed read is retried until then. */
function settling(
  host: ToolHost,
  sandbox: Sandbox,
  id: string,
  {
    limits,
    ms,
    every = '100 millis',
    done = () => false,
  }: { limits: ProgressLimits; ms: number; every?: Duration.Input; done?: (row: Row) => boolean },
) {
  const read = Effect.clockWith((clock) =>
    Effect.tryPromise(() => refreshBackground(host, sandbox, id, limits, clock)),
  );

  return read.pipe(
    Effect.map(({ row }) => row),
    Effect.catch(() => Effect.sync(() => readBackground(host.store, id))),
    Effect.repeat({
      until: (row) => !row || !isOpenRow(row) || done(row),
      schedule: Schedule.upTo(Schedule.spaced(every), { duration: ms }),
    }),
  );
}

const settle = (...args: Parameters<typeof settling>) => Effect.runPromise(settling(...args));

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

/** Refreshes some commands, or as a keep-alive tick does every open one. Returns whether any changed state. */
export async function refreshBackgrounds(
  host: ToolHost,
  sandbox: Sandbox,
  open = listOpenBackground(host.store),
): Promise<boolean> {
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
 * Waits until a command of `owner` ends, for so long at most, or until a message of the person's waits for the chat that
 * asks. Throws once aborted.
 */
export const awaitEnd = (
  { asks, owner }: { asks: ToolHost; owner: ToolHost },
  sandbox: Sandbox,
  id: string,
  ms: number,
  signal: AbortSignal,
) =>
  Effect.runPromise(
    Effect.raceFirst(
      settling(owner, sandbox, id, { limits: watchingLimits(owner.env), ms, every: '500 millis' }),
      awaitSteer(asks),
    ),
    { signal },
  );

/**
 * Lets a tool call's command go on in the background, as one write: the same process under the same ID. The call that
 * runs again finds that, and `last`, which its answer showed. Returns the call's command as it is then: one that has
 * ended in the meantime isn't handed over.
 */
export function handOver(
  host: ToolHost,
  { ref, conversationId }: ToolCallContext,
  last: ShellProgress | undefined,
): CommandOperation {
  const { store } = host;

  return store.transaction(() => {
    const current = readCommand(store, ref);

    if (!current) throw new Error('Missing command');
    if (!isOpen(current)) return current;
    const { command, cwd } = decode(ShellInput, current.intent);

    const row = StoredBackgroundCommand.parse({
      id: current.record.identity.operationId,
      command,
      cwd,
      conversationId: String(conversationId),
      startedAt: current.startedAt,
      record: current.record,
      checkedAt: iso(current.record.lastSeenAt),
      endedAt: null,
      handedOver: true,
      wakeAt: nextWake(host),
      reader: ref,
    });

    saveBackground(store, row);
    const next = { ...current, handedOver: true };
    saveCommand(store, next, last);
    host.reconciler.watch();

    return next;
  });
}

/**
 * Marks a stop without touching the sandbox. Every later refresh sends the cancel marker until the command ends, so a
 * stop asked for while the sandbox sleeps happens at the first look after it wakes.
 */
export const requestStop = (host: ToolHost, id: string, by: 'agent' | 'user', isOwn = by === 'agent') =>
  host.store.transaction(() => {
    // The agent that stops its own command knows of the end, whenever that comes.
    if (isOwn) forget(host, id);

    return move(host, id, { kind: 'stop_asked', by });
  });

/** How long a stop waits to be confirmed: the stop limit, and a moment for the supervisor's last save. */
export const stopWaitMs = (env: ToolHost['env']) => stoppingLimits(env).frozenMs + 3_000;

/**
 * Stops a command now: marks the stop, writes its cancel marker, and waits `stopWaitMs` for the supervisor to
 * confirm. The supervisor signals the whole process group. An unconfirmed stop stays `running`, and a later refresh
 * finishes it. `isOwn` is false when another chat's agent stops it: the one that waits for it is told of the end.
 */
export async function stopBackground(
  host: ToolHost,
  sandbox: Sandbox,
  id: string,
  by: 'agent' | 'user',
  isOwn?: boolean,
): Promise<Row | undefined> {
  const marked = requestStop(host, id, by, isOwn);

  if (!marked || !isOpenRow(marked)) return marked;

  try {
    await writeCancelMarker(sandbox, marked.record.identity);
  } catch {
    // Marked: the next refresh sends the marker again.
    return marked;
  }

  return settle(host, sandbox, id, { limits: stoppingLimits(host.env), ms: stopWaitMs(host.env) });
}

/**
 * The sandbox `workspaceId` was deleted or replaced, so the process of every open command in it is gone, a tool call's
 * included. They end now, truthfully. Another chat may have replaced the sandbox meanwhile, and what runs in the new one
 * goes on. Without an ID, the chat has no sandbox any more. Returns whether any ended.
 */
export function endCommandsOfDeletedSandbox(host: ToolHost, workspaceId: string | undefined): boolean {
  const wasThere = ({ record }: Pick<Row, 'record'>) =>
    workspaceId === undefined || record.identity.workspaceId === workspaceId;

  const calls = openCommands(host.store).filter(wasThere);
  for (const { call } of calls) moveCommand(host, call, { kind: 'sandbox_deleted' });
  const open = listOpenBackground(host.store).filter(wasThere);

  host.store.transaction(() => {
    for (const { id } of open) move(host, id, { kind: 'sandbox_deleted' });
  });

  return calls.length > 0 || open.length > 0;
}

/** The sandbox that the session's commands run in. Undefined when it was deleted, and then they have ended. */
export async function sandboxOfCommands(host: ToolHost): Promise<Sandbox | undefined> {
  const workspaceId = host.store.place()?.workspaceId;

  try {
    return await toolWorkspace(host);
  } catch (error) {
    if (workspaceId !== undefined && !(await sandboxDeleted(host, workspaceId))) throw error;
    endCommandsOfDeletedSandbox(host, workspaceId);

    return undefined;
  }
}
