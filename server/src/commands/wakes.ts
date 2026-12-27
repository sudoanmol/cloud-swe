import type { BackgroundCommand } from '@cloud-swe/protocol/background';
import { Effect, Schedule } from 'effect';

import type { CallRef } from '../harness/entries.ts';
import { Inputs } from '../harness/inputs.ts';
import { keepLines } from '../harness/output.ts';
import type { Said } from '../harness/said.ts';
import { awaitWake, timesTold, unwake, wake } from '../harness/threads.ts';
import { through } from '../harness/tool-call.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { cutText } from '../lib/text.ts';
import {
  backgroundCommandView,
  describe,
  isOpenRow,
  listBackground,
  readBackground,
  type Row,
  saveBackground,
  StoredBackgroundCommand,
} from './background-store.ts';
import { transition } from './state.ts';

// An agent may end its turn while a command still runs, and is woken when it ends. What tells it is on its way like a
// message from another chat (harness/threads.ts), so it joins the run that is going on or starts one, and holds back a
// subagent's report. `specs/Wakes.tla` checks the order of the steps.

type Clock = { env: Pick<ToolHost['env'], 'COMMAND_REMIND_MS'> };
type Host = Clock & Pick<ToolHost, 'store' | 'threads'>;

// How often the agent is told that a command still runs. One that hangs would otherwise wake it for ever. Its end is
// still told after that, until it has run for a day: watching it keeps the sandbox awake and holds back a report.
export const MAX_REMINDERS = 20;
const WATCHED_MS = 24 * 3_600_000;
const watchedUntil = (row: Row) => Date.parse(row.startedAt) + WATCHED_MS;

// How much of a command and of its output a message about it shows. `bash_output` has the rest.
const COMMAND_CHARS = 300;
const TAIL = { lines: 60, bytes: 4096 };

// How long a call still waits for its command once the person has sent a message, so that a quick one answers as usual.
const STEER_GRACE = '3 seconds';
const minutes = (ms: number) => Math.round(ms / 60_000);

/** Ends when something the person sent waits to be read, and the call that waits for a command has to return for it. */
export const awaitSteer = ({ store, transcript }: Pick<ToolHost, 'store' | 'transcript'>) =>
  Effect.sync(() => new Inputs(store.db, store.id, transcript).hasSteer(store.requireSession().conversationId)).pipe(
    Effect.repeat({ until: Boolean, schedule: Schedule.spaced('500 millis') }),
    Effect.andThen(Effect.sleep(STEER_GRACE)),
  );

/** When the agent is next told that a command still runs. */
export const nextWake = ({ env }: Clock): string => new Date(Date.now() + env.COMMAND_REMIND_MS).toISOString();

/** The words that wake the agent for a command: the end of its output, with what the agent has to know around it. */
function wakeWords({ env, store }: Host, row: Row, view: BackgroundCommand): Omit<Said, 'from'> {
  const ran = Math.max(0, Date.now() - Date.parse(row.startedAt));
  const after = ran < 120_000 ? `${Math.round(ran / 1000)} s` : `${minutes(ran)} min`;
  const { text } = keepLines(row.record.output, 'tail', TAIL);
  const isLast = timesTold(store.db, store.id, row.id) + 1 >= MAX_REMINDERS;
  const until = new Date(watchedUntil(row)).toISOString();
  const ahead = isLast
    ? `You are not reminded of it again, and only woken if it ends before ${until}`
    : `You are woken when it ends, or in ${minutes(env.COMMAND_REMIND_MS)} minutes`;
  const again = row.wakeAt === null ? 'You are not woken for it again' : ahead;

  const start = `[Your background command ${row.id}: ${describe(view)} after ${after}]\n\nCommand: ${cutText(row.command, COMMAND_CHARS)}`;

  return {
    before: `${start}\n\n${text ? 'The end of its output:\n' : 'It has written nothing.'}`,
    text,
    ...(isOpenRow(row) && {
      after: `\n\n${again}. If it looks stuck, find out why, or stop it: ${through('bash_stop', { id: row.id })}.`,
    }),
  };
}

/** Tells the agent of a command's end, or that it still runs after a while. Part of the write that saves `row`. */
export function withWake(host: Host, row: Row): Row {
  const { store, threads } = host;
  const isOpen = isOpenRow(row);

  if (row.wakeAt === null || (isOpen && Date.now() < Date.parse(row.wakeAt))) return row;
  const told = timesTold(store.db, store.id, row.id);
  const isWatched = isOpen && (told + 1 < MAX_REMINDERS || Date.now() < watchedUntil(row));

  if (isWatched && told >= MAX_REMINDERS) return row;
  // The agent is told as well when it is let go: a run has to end for a report to go out.
  const next = { ...row, wakeAt: isWatched ? nextWake(host) : null };
  const view = backgroundCommandView(next);
  wake(store.db, store.id, view, { words: wakeWords(host, next, view), call: row.reader });
  threads.arrived(store.id);

  return next;
}

/** The agent is woken for a command no more. */
export function forget({ store }: Pick<ToolHost, 'store'>, id: string) {
  store.transaction(() => {
    const row = readBackground(store, id);
    unwake(store.db, store.id, id);
    if (row && row.wakeAt !== null) saveBackground(store, { ...row, wakeAt: null });
  });
}

/** A call begins to read a command. It tells the agent of the end itself, so no message does while it is open. */
export function readBy({ store }: Pick<ToolHost, 'store'>, id: string, reader: CallRef) {
  store.transaction(() => {
    const row = readBackground(store, id);

    if (!row) return;
    saveBackground(store, StoredBackgroundCommand.parse({ ...row, reader }));
    awaitWake(store.db, store.id, id, reader);
  });
}

/** A call's answer shows how a command stands, so no message has to say the same. */
export function heard(host: Clock & Pick<ToolHost, 'store'>, shown: Row) {
  const { store } = host;

  store.transaction(() => {
    const row = readBackground(store, shown.id);

    // It has ended or was let go since: the message on its way says something new.
    if (isOpenRow(shown) && !row?.wakeAt) return;
    unwake(store.db, store.id, shown.id);
    if (row?.wakeAt) saveBackground(store, { ...row, wakeAt: nextWake(host) });
  });
}

/**
 * Takes back every wake, or those for commands started since `since`. With `stops` the commands that a call handed over
 * are to stop too, as the person's stop would have ended them during the call. Returns those the agent hears no more
 * of. Called inside a transaction.
 */
export function dismissCommands(
  { store }: Pick<ToolHost, 'store'>,
  { since = '', stops }: { since?: string; stops: boolean },
): string[] {
  return listBackground(store)
    .filter(({ startedAt }) => startedAt >= since)
    .flatMap((row) => {
      const isStopped = stops && row.handedOver && isOpenRow(row);
      const wasDue = unwake(store.db, store.id, row.id) || row.wakeAt !== null;
      const record = isStopped ? transition(row.record, { kind: 'stop_asked', by: 'user' }) : row.record;
      saveBackground(store, { ...row, record, wakeAt: null });

      return isStopped || wasDue ? [row.id] : [];
    });
}
