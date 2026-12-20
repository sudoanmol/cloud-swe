/**
 * Path: specs/ts/command-poll.tla.ts
 * Used by: TLA-ts, run by hand (see Models in AGENTS.md).
 * Purpose: The bash tool's poll (pollCommand, judge, nextBeat, advance) with time in it: a supervisor that keeps beating is never called silent, across an E2B pause that the poll's own read wakes.
 */

// judge() and advance() are copied from server/src/sandbox/command-records.ts (2026-12-19), types trimmed, and confirm()
// follows nextBeat() there: TLA-ts can't load that module, whose imports reach node:buffer. One tick is one poll
// interval (500 ms in production) and one supervisor heartbeat (200 ms). The silence limit is 3 ticks here (15 s in
// production), the confirm window 1 tick (2 s). Assumed: a woken supervisor beats, or makes its first save, within the
// confirm window. Left out: read failures (they only clear reachedAt, so silence counts from later), the cancel marker
// and dispatch (Commands.tla covers both), output, and a second pause.

type Progress =
  | { kind: 'running'; heartbeat: number; output: string; outputBytes: number }
  | { kind: 'exited'; heartbeat: number; output: string; outputBytes: number; exitCode: number; termination: 'exit' };

type OpenRecord = {
  kind: 'prepared' | 'running';
  identity: string;
  cancelRequested: boolean;
  heartbeat: number;
  lastSeenAt: number;
  output: string;
  outputBytes: number;
};

type ProgressLimits = { missingMs: number; frozenMs: number };

type Verdict = { kind: 'waiting' } | { kind: 'silent' } | { kind: 'advanced'; progress: Progress };

type Saved = { kind: 'prepared' | 'running' | 'exited' | 'lost'; heartbeat: number; lastSeenAt: number };

// ---- Copied from server/src/sandbox/command-records.ts ----
function judge(
  record: OpenRecord,
  progress: Progress | null,
  limits: ProgressLimits,
  now: number,
  reachedAt = 0,
): Verdict {
  if (
    progress?.kind === 'exited' ||
    (progress !== null && (record.kind === 'prepared' || progress.heartbeat > record.heartbeat))
  )
    return { kind: 'advanced', progress };

  return now - Math.max(record.lastSeenAt, reachedAt) >= (progress === null ? limits.missingMs : limits.frozenMs)
    ? { kind: 'silent' }
    : { kind: 'waiting' };
}

function advance(record: OpenRecord, progress: Progress, now: number): Saved {
  return progress.kind === 'exited'
    ? { kind: 'exited', heartbeat: progress.heartbeat, lastSeenAt: now }
    : { kind: 'running', heartbeat: progress.heartbeat, lastSeenAt: now };
}
// ---- End of copy ----

const SILENCE = 3;
const CONFIRM = 1;
const LIMITS = { missingMs: SILENCE, frozenMs: SILENCE };
const END = 7;

let now = 0;

// The supervisor in the sandbox: it starts within a tick of dispatch and then beats every tick while the sandbox runs.
let sup: 'starting' | 'running' | 'exited' | 'dead' = 'starting';
let file: Progress | null = null;
let lastBeat = 0;
let paused = false;
let pausedOnce = false;

// The durable record, and the poll's own memory: reachedAt, and the deadline of a nextBeat() under way.
let rec: Saved = { kind: 'prepared', heartbeat: 0, lastSeenAt: 0 };
let reachedAt: number | null = null;
let confirmUntil: number | null = null;
let confirmFrom: Progress | null = null;
let lastPoll = 0;

const open = () => rec.kind === 'prepared' || rec.kind === 'running';

const openRecord = (): OpenRecord => ({
  kind: rec.kind === 'prepared' ? 'prepared' : 'running',
  identity: 'cmd',
  cancelRequested: false,
  heartbeat: rec.heartbeat,
  lastSeenAt: rec.lastSeenAt,
  output: '',
  outputBytes: 0,
});

export const tick = () => {
  if (now >= END) return;

  // The poll reads every tick, and a running sandbox's supervisor beats every tick: neither may be skipped.
  if (open() && now + 1 - lastPoll > 1) return;

  if (!paused && sup === 'running' && now + 1 - lastBeat > 1) return;

  if (!paused && sup === 'starting' && now + 1 > 1) return;
  now += 1;
};

export const supervisorStarts = () => {
  if (paused || sup !== 'starting') return;
  sup = 'running';
  file = { kind: 'running', heartbeat: 0, output: '', outputBytes: 0 };
  lastBeat = now;
};

export const supervisorBeats = () => {
  if (paused || sup !== 'running' || file === null || lastBeat >= now) return;
  file = { ...file, kind: 'running', heartbeat: file.heartbeat + 1 };
  lastBeat = now;
};

export const commandExits = () => {
  if (paused || sup !== 'running' || file === null) return;
  sup = 'exited';
  file = { kind: 'exited', heartbeat: file.heartbeat, output: '', outputBytes: 0, exitCode: 0, termination: 'exit' };
};

export const supervisorDies = () => {
  if (paused || sup !== 'running') return;
  sup = 'dead';
};

/** E2B pauses the sandbox at its plan's limit: the supervisor freezes, and keeps its processes. */
export const sandboxPauses = () => {
  if (paused || pausedOnce) return;
  paused = true;
  pausedOnce = true;
};

/**
 * A read of a paused sandbox connects, which resumes it (`e2bSandbox`'s `on`), then reads the file. The resume takes
 * `latency` ticks; the supervisor wakes with the sandbox and may beat before the read lands, or not.
 */
function wake(latency: number, beatsFirst: boolean) {
  now += latency;
  paused = false;

  if (beatsFirst && sup === 'running' && file !== null) {
    file = { ...file, kind: 'running', heartbeat: file.heartbeat + 1 };
    lastBeat = now;
  }
}

/** reconcileCommand(): judge the read, and confirm a silent verdict with nextBeat() before ending the command. */
function judgeAndApply() {
  const record = openRecord();
  const verdict = judge(record, file, LIMITS, now, reachedAt ?? 0);

  if (verdict.kind === 'silent') {
    confirmUntil = now + CONFIRM;
    confirmFrom = file;
  } else if (verdict.kind === 'advanced') rec = advance(record, verdict.progress, now);

  lastPoll = now;
}

/** One nextBeat() read: a report past the one judged silent advances the record; past the deadline, it is lost. */
function confirm() {
  const last = confirmFrom?.kind === 'running' ? confirmFrom.heartbeat : -1;

  if (file !== null && (file.kind === 'exited' || file.heartbeat > last)) {
    rec = advance(openRecord(), file, now);
    confirmUntil = null;
  } else if (confirmUntil !== null && now >= confirmUntil) {
    rec = { ...rec, kind: 'lost' };
    confirmUntil = null;
  }

  lastPoll = now;
}

/** One poll of a running sandbox: pollCommand sets reachedAt on its first try, then reconcileCommand reads and judges. */
export const poll = () => {
  if (!open() || paused || confirmUntil !== null || lastPoll === now) return;
  reachedAt ??= now;
  judgeAndApply();
};

/** The same poll when its read lands on a paused sandbox and wakes it. */
export const pollWakes = (latency: 0 | 1 | 2 | 3, beatsFirst: boolean) => {
  if (!open() || !paused || confirmUntil !== null || now + latency > END) return;
  reachedAt ??= now;
  wake(latency, beatsFirst);
  judgeAndApply();
};

export const confirmRead = () => {
  if (confirmUntil === null || paused) return;
  confirm();
};

export const confirmReadWakes = (latency: 0 | 1 | 2 | 3, beatsFirst: boolean) => {
  if (confirmUntil === null || !paused || now + latency > END) return;
  wake(latency, beatsFirst);
  confirm();
};

/** A command is called lost only when its supervisor is really gone. */
export const lostOnlyWhenGone = () => rec.kind !== 'lost' || sup === 'dead';

/** The record says exited only when the supervisor wrote that exit. */
export const exitIsReal = () => rec.kind !== 'exited' || sup === 'exited';
