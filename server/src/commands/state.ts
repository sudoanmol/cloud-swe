import { z } from 'zod';

import type { Env } from '../env.ts';
import { midCharacter } from './output-slice.ts';
import { CommandIdentity, type ShellProgress } from './supervisor.ts';

/** Who asked for a command to stop: `server` for one that nothing waits for any more. */
const StoppedBy = z.enum(['agent', 'user', 'server']);

const command = {
  identity: CommandIdentity,
  stoppedBy: StoppedBy.nullable(),
  // The end of what it wrote, and how much that was in all.
  output: z.string().max(8192),
  outputBytes: z.int().nonnegative(),
};

const open = { ...command, heartbeat: z.int().nonnegative(), lastSeenAt: z.number().nonnegative() };

const OpenRecord = z.discriminatedUnion('kind', [
  z.strictObject({ ...open, kind: z.literal('prepared') }),
  z.strictObject({ ...open, kind: z.literal('running') }),
  // Nobody knows whether it still runs.
  z.strictObject({ ...open, kind: z.literal('uncertain') }),
]);

export type OpenRecord = z.infer<typeof OpenRecord>;

const LostCause = z.enum(['sandbox_deleted', 'silent', 'unconfirmed']);

/** How a command stands, whether a tool call waits for it or it runs in the background. */
export const CommandRecord = z.discriminatedUnion('kind', [
  ...OpenRecord.options,
  z.strictObject({
    ...command,
    kind: z.literal('exited'),
    exitCode: z.int(),
    termination: z.enum(['exit', 'cancelled', 'timeout']),
  }),
  // The supervisor is gone or never ran. A cancel marker stops a late start, but work it began may have happened.
  z.strictObject({ ...command, kind: z.literal('lost'), cause: LostCause }),
]);

export type CommandRecord = z.infer<typeof CommandRecord>;

export const UNRESOLVED = 'Remote command outcome is unresolved; no automatic re-execution';

const LOST = {
  sandbox_deleted: 'The sandbox was deleted, which ended this command; it may have partially run and was not retried',
  silent: 'The command stopped reporting; it may have partially run and was not retried',
  unconfirmed: "The command's start couldn't be confirmed, so it may not have run; it was not retried",
} as const satisfies Record<z.infer<typeof LostCause>, string>;

/** Why nobody knows how a command ended, in the words the model and the person read. */
export const lostReason = ({ cause }: Extract<CommandRecord, { kind: 'lost' }>) => LOST[cause];

export const isOpenRecord = (record: CommandRecord): record is OpenRecord =>
  record.kind !== 'exited' && record.kind !== 'lost';

/** The record of a command that is about to be sent. */
export const prepared = (identity: z.input<typeof CommandIdentity>, now: number): CommandRecord => ({
  kind: 'prepared',
  identity: CommandIdentity.parse(identity),
  stoppedBy: null,
  heartbeat: 0,
  lastSeenAt: now,
  output: '',
  outputBytes: 0,
});

/** Something that happened to a command, or that was found out about it. */
export type CommandEvent =
  | { kind: 'stop_asked'; by: z.infer<typeof StoppedBy> }
  /** It was waited for until a deadline, or its stop was, and it said nothing that ends it. */
  | { kind: 'unresolved' }
  | { kind: 'reported'; progress: ShellProgress; at: number }
  /** Its supervisor has said nothing new for as long as it may. */
  | { kind: 'silent' }
  | { kind: 'sandbox_deleted' };

/** The last `limit` UTF-8 bytes of `text`, starting on a character boundary, so byte offsets into it stay exact. */
function utf8Tail(text: string, limit: number) {
  const bytes = new TextEncoder().encode(text);
  let start = Math.max(0, bytes.length - limit);

  while (midCharacter(bytes[start])) start++;

  return new TextDecoder().decode(bytes.subarray(start));
}

/** The one rule for how a command's record moves on. An end is final: nothing changes an ended one. */
export function transition(record: CommandRecord, event: CommandEvent): CommandRecord {
  if (!isOpenRecord(record)) return record;
  const { kind, heartbeat, lastSeenAt: _, ...kept } = record;

  switch (event.kind) {
    case 'stop_asked':
      return { ...record, stoppedBy: record.stoppedBy ?? event.by };
    case 'unresolved':
      return { ...record, kind: 'uncertain' };
    case 'sandbox_deleted':
      return { ...kept, kind: 'lost', cause: 'sandbox_deleted' };
    case 'silent':
      return { ...kept, kind: 'lost', cause: kind === 'prepared' ? 'unconfirmed' : 'silent' };
    case 'reported': {
      const { progress, at } = event;
      const seen = { ...kept, output: utf8Tail(progress.output, 8192), outputBytes: progress.outputBytes };

      if (progress.kind === 'exited')
        return { ...seen, kind: 'exited', exitCode: progress.exitCode, termination: progress.termination };

      // Another look may have seen a newer one meanwhile.
      if (kind === 'running' && progress.heartbeat < heartbeat) return record;

      return { ...seen, kind: 'running', heartbeat: progress.heartbeat, lastSeenAt: at };
    }
  }
}

/** How long a command may show no progress before it is declared lost. */
export type ProgressLimits = { missingMs: number; frozenMs: number };

export function watchingLimits(env: Pick<Env, 'COMMAND_SILENCE_MS'>): ProgressLimits {
  return { missingMs: env.COMMAND_SILENCE_MS, frozenMs: env.COMMAND_SILENCE_MS };
}

// A cancel marker is already written: the supervisor saves before checking it, so a missing file cannot start later.
export function stoppingLimits(env: Pick<Env, 'COMMAND_STOP_MS'>): ProgressLimits {
  return { missingMs: 0, frozenMs: env.COMMAND_STOP_MS };
}

/** What one read of a command says: something that happened to it, or nothing yet. */
export type Verdict = { kind: 'waiting' } | Extract<CommandEvent, { kind: 'reported' | 'silent' | 'sandbox_deleted' }>;

/**
 * Silence counts from the last progress seen, or from `reachedAt` (when this poll last reached the sandbox) if that is
 * later: after a pause or an outage, the supervisor needs a moment to beat again before an old heartbeat means anything.
 * Background commands pass no `reachedAt`: after a gap they watch for the next heartbeat instead. The first progress a
 * prepared record sees counts whatever its heartbeat, so a supervisor that started late isn't taken for silent.
 */
export function judge(
  record: OpenRecord,
  progress: ShellProgress | null,
  limits: ProgressLimits,
  now: number,
  reachedAt = 0,
): Verdict {
  if (
    progress?.kind === 'exited' ||
    (progress !== null && (record.kind === 'prepared' || progress.heartbeat > record.heartbeat))
  )
    return { kind: 'reported', progress, at: now };

  return now - Math.max(record.lastSeenAt, reachedAt) >= (progress === null ? limits.missingMs : limits.frozenMs)
    ? { kind: 'silent' }
    : { kind: 'waiting' };
}
