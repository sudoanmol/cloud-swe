import { Timestamp, ToolCallId } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS, BackgroundCommand } from '@cloud-swe/protocol/background';
import { z } from 'zod';

import { encode } from '../db/state.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { cutText } from '../lib/text.ts';
import { CommandRecord, isOpenRecord, lostReason, type OpenRecord } from './state.ts';

// A background command, with a tool call's command state machine as `record`.
export const StoredBackgroundCommand = z.object({
  id: z.uuid(),
  command: z.string(),
  cwd: z.string(),
  conversationId: z.string(),
  startedAt: Timestamp,
  record: CommandRecord,
  checkedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
  /** A tool call started it and handed it over when it took long. The person's stop ends it with the run. */
  handedOver: z.boolean(),
  /** When the agent is next told that it still runs. It is told of the end too, unless this is null. */
  wakeAt: Timestamp.nullable(),
  /** The call that reads its output, or did last. */
  reader: z.strictObject({ entryId: z.int().positive(), callId: ToolCallId }).nullable(),
});

export type Row = z.infer<typeof StoredBackgroundCommand>;

export type OpenRow = Row & { record: OpenRecord };

export const isOpenRow = (row: Row): row is OpenRow => isOpenRecord(row.record);

export function readBackground(store: SessionStore, id: string): Row | undefined {
  return store.db.record(
    StoredBackgroundCommand,
    'SELECT record FROM background_commands WHERE session_id = ? AND id = ?',
    store.id,
    id,
  );
}

export function saveBackground(store: SessionStore, row: Row) {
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
      return BackgroundCommand.parse({ ...common, state: 'running', stopping: record.stoppedBy !== null });
    case 'exited': {
      const stopped = record.termination === 'cancelled';

      return BackgroundCommand.parse({
        ...common,
        state: 'exited',
        exitCode: record.exitCode,
        termination: stopped ? 'stopped' : record.termination,
        stoppedBy: stopped ? record.stoppedBy : null,
        endedAt,
      });
    }

    case 'lost':
      return BackgroundCommand.parse({ ...common, state: 'lost', reason: lostReason(record), endedAt });
  }
}

export const listOpenBackground = (store: SessionStore): OpenRow[] => listBackground(store).filter(isOpenRow);

/** The commands the agent is to be woken for. */
export const dueCommands = (store: SessionStore) => listOpenBackground(store).filter(({ wakeAt }) => wakeAt !== null);

/** How a command stands, in the words the agent reads. */
export const describe = (command: BackgroundCommand) => {
  switch (command.state) {
    case 'starting':
      return 'starting';
    case 'running':
      return command.stopping ? 'running, stop requested' : 'running';
    case 'exited':
      return command.termination === 'exit'
        ? `exited with code ${command.exitCode}`
        : `${command.termination === 'timeout' ? 'timed out' : `stopped by the ${command.stoppedBy ?? 'system'}`} (code ${command.exitCode})`;
    case 'lost':
      return `lost: ${command.reason}`;
  }
};
