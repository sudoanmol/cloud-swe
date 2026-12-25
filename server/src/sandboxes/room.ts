import { setTimeout } from 'node:timers/promises';

import type { WorkspaceWait } from '@cloud-swe/protocol';

import { logEvent } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { isShortage, type Shortage, type WorkspaceError } from './errors.ts';

/** A sandbox and the chat it belongs to. */
export type Place = { sessionId: string; workspaceId: string };

/** What the chats in line wait for: that a shortage ends, or that the provider answers. */
export type Blocked = Shortage | 'unavailable';

/**
 * Why an ask got no sandbox though asking again may get one. `uncertain` is of its sandbox alone: the provider may still
 * be making it for an earlier try, or it has its start and can't be used yet.
 */
export type TurnedAway = Blocked | 'uncertain';

type Settings = {
  /** How often the first in line looks whether it may ask. */
  retryMs: number;
  /** How long any chat waits. */
  waitMs: number;
  /** How long a chat goes on asking when nobody answers. */
  silentMs: number;
  /** Whether the pause between two asks grows, for a provider that wants to be left alone. */
  pauses: boolean;
  /** Tells a chat's clients that it began or ended to wait, or waits for something else. */
  changed: (sessionId: string) => void;
  /** Called once when an outage begins (`isOutage`). */
  outage: () => void;
};

/** One call that needs a sandbox. Each call of a chat has its own, so one that ends takes nothing from the others. */
type Ask = Place & {
  since: number;
  /** How many starts it got. Those that came to nothing are why it still asks. */
  starts: number;
  /** Since when nobody has answered it, or its sandbox is uncertain. */
  silentSince?: number;
  /** Its sandbox is uncertain, or has its start and is waited for. So it asks by itself and holds nobody up. */
  isApart: boolean;
};

type Answered<T> = { answer: T; why?: TurnedAway; isOver: boolean };

const WAITS_FOR = {
  no_memory: 'memory',
  no_machine: 'machine',
  no_starts: 'starts',
  too_many: 'limit',
  unavailable: 'answer',
  uncertain: 'answer',
} satisfies Record<TurnedAway, WorkspaceWait['for']>;

// The pause doubles up to this many times `retryMs`, which is a minute.
const LONGEST_PAUSE = 20;
// What nobody has heard of for this long says nothing about the present.
const STALE_MS = 10 * 60_000;
// A start costs one of the provider's, so a sandbox that never comes up gets no more than these.
const MOST_STARTS = 2;

/**
 * The chats that wait until one provider can start their sandbox, first come, first served. Only the first one asks, and
 * what it hears holds for all. Nothing was made or woken for them, so asking again is safe. Nothing is stored: after a
 * restart, the runs that go on ask again.
 */
export class RoomLine {
  /** Every ask under way, also the first of a chat, which isn't in line yet. */
  private readonly asks = new Set<Ask>();
  private readonly line: Ask[] = [];
  /** What the line waits for. */
  private why: Blocked = 'unavailable';
  /** How often in a row the provider turned somebody away, and until when nobody asks it again. */
  private pause = { times: 0, until: 0 };
  /** The first and the last time that it had no machine, since it last started one. */
  private noMachine: { since: number; last: number } | undefined;
  private readonly settings: Settings;

  constructor(settings: Settings) {
    this.settings = settings;
  }

  /** What the chat's sandbox is waited for, if it is. */
  waitOf(workspaceId: string): WorkspaceWait | undefined {
    const ask = this.line.find((one) => one.workspaceId === workspaceId);

    if (!ask) return undefined;
    const { until } = this.pause;

    return {
      for: WAITS_FOR[ask.isApart ? 'uncertain' : this.why],
      since: new Date(ask.since).toISOString(),
      ...(until > Date.now() && { nextTryAt: new Date(until).toISOString() }),
    };
  }

  /** Why this sandbox, or a new one, may not be asked for now: another is ahead, or the provider wants to be left alone. */
  blocked(workspaceId?: string): Blocked | undefined {
    const first = this.line.find(({ isApart }) => !isApart);
    const isBehind = first !== undefined && first.workspaceId !== workspaceId;

    return isBehind || Date.now() < this.pause.until ? this.why : undefined;
  }

  /** Whether the provider has had no machine for longer than a moment, as far as anybody here knows. */
  isOutage(): boolean {
    if (!this.noMachine) return false;
    const { since, last } = this.noMachine;

    return (
      last - since >= LONGEST_PAUSE * this.settings.retryMs && Date.now() < Math.max(last, this.pause.until) + STALE_MS
    );
  }

  /**
   * What the provider answered to a start: a shortage, or nothing when it starts one. Then the next in line may ask, since
   * a sandbox that takes long to come up holds up nobody else.
   */
  heard(workspaceId: string, failed: WorkspaceError | undefined) {
    if (!failed || isShortage(failed.reason)) this.wasAnswered();

    if (!failed) {
      this.pause = { times: 0, until: 0 };
      this.noMachine = undefined;

      for (const ask of [...this.asks].filter((one) => one.workspaceId === workspaceId)) {
        ask.starts += 1;
        this.leave(ask);
      }
    } else if (isShortage(failed.reason)) {
      const now = Date.now();
      const wasOutage = this.isOutage();

      if (failed.reason === 'no_machine') {
        const isNew = !this.noMachine || now >= Math.max(this.noMachine.last, this.pause.until) + STALE_MS;
        this.noMachine = { since: isNew || !this.noMachine ? now : this.noMachine.since, last: now };
      }

      this.turnedAway(failed.reason, failed.retryAfterMs);
      if (!wasOutage && this.isOutage()) this.settings.outage();
    }
  }

  /** Waits for a sandbox that has its start. Until that is over, its chat holds nobody up. */
  async aside<T>(workspaceId: string, wait: () => Promise<T>): Promise<T> {
    const put = (isApart: boolean) => {
      for (const ask of this.asks) if (ask.workspaceId === workspaceId) ask.isApart = isApart;
    };

    put(true);

    try {
      return await wait();
    } finally {
      put(false);
    }
  }

  private wasAnswered() {
    for (const ask of this.asks) if (!ask.isApart) ask.silentSince = undefined;
  }

  /** Nobody asks for a while, longer each time. */
  private turnedAway(why: Blocked, retryAfterMs = 0) {
    const { retryMs, pauses, changed } = this.settings;
    const now = Date.now();
    const { times: before, until } = now < this.pause.until + STALE_MS ? this.pause : { times: 0, until: 0 };
    // Several that asked at once were turned away once.
    const times = now < until ? before : before + 1;
    const ms = Math.max(retryAfterMs, retryMs * Math.min(2 ** (times - 1), LONGEST_PAUSE));
    this.why = why;
    this.pause = { times, until: pauses ? now + ms : 0 };
    for (const { sessionId } of this.line) changed(sessionId);
  }

  /** Puts a chat in line. One whose start came to nothing goes back to where it was. */
  private join(ask: Ask, why: TurnedAway) {
    if (this.line.length === 0) this.why = why === 'uncertain' ? 'unavailable' : why;
    const later = this.line.findIndex(({ since }) => since > ask.since);
    this.line.splice(later < 0 ? this.line.length : later, 0, ask);
    this.settings.changed(ask.sessionId);
  }

  private leave(ask: Ask) {
    const at = this.line.indexOf(ask);

    if (at < 0) return;
    this.line.splice(at, 1);
    this.settings.changed(ask.sessionId);
  }

  /** Asks once, and returns whether to stop asking: it was answered, or there is no use. */
  private async attempt<T>(
    ask: Ask,
    attempt: () => Promise<T>,
    turnedAway: (answer: T) => TurnedAway | undefined,
  ): Promise<Answered<T>> {
    const { starts } = ask;
    const wasBlocked = this.blocked(ask.workspaceId) !== undefined;
    const answer = await attempt();
    const why = turnedAway(answer);
    ask.isApart = why === 'uncertain';

    // It got a start, and that failed. This says nothing of the provider.
    if (why && ask.starts > starts) return { answer, why, isOver: ask.starts >= MOST_STARTS };

    if (why === 'unavailable' && !wasBlocked) this.turnedAway(why);
    else if (!ask.isApart) return { answer, why, isOver: !why };
    ask.silentSince ??= Date.now();

    return { answer, why, isOver: Date.now() - ask.silentSince >= this.settings.silentMs };
  }

  /**
   * Asks for a sandbox, and while it can't start, again and again: until it can, `signal` aborts, `waitMs` pass, nobody
   * has answered for `silentMs`, or `unneeded` gives an answer instead. `attempt` must refuse when it may not ask
   * (`blocked`), and `turnedAway` says of an answer whether asking again may help.
   */
  async ask<T, U = never>(
    { sessionId, workspaceId }: Place,
    attempt: () => Promise<T>,
    turnedAway: (answer: T) => TurnedAway | undefined,
    { signal, unneeded = () => undefined }: { signal: AbortSignal; unneeded?: () => U | undefined },
  ): Promise<T | U> {
    const needless = unneeded();

    if (needless !== undefined) return needless;
    const ask: Ask = { sessionId, workspaceId, since: Date.now(), starts: 0, isApart: false };
    const again = () => this.attempt(ask, attempt, turnedAway);
    this.asks.add(ask);

    try {
      const { answer, why, isOver } = await again();

      if (!why || isOver) return answer;

      const last = await tracedWake(
        sessionId,
        'wait',
        () => this.wait(ask, why, again, { signal, unneeded }),
        (end) => end.why,
      );

      return last.answer;
    } finally {
      this.asks.delete(ask);
    }
  }

  private async wait<T, U>(
    ask: Ask,
    first: TurnedAway,
    attempt: () => Promise<Answered<T>>,
    { signal, unneeded }: { signal: AbortSignal; unneeded: () => U | undefined },
  ): Promise<{ answer: T | U; why?: TurnedAway }> {
    const { retryMs, waitMs } = this.settings;
    const about = { chat: ask.sessionId, sandbox: ask.workspaceId };
    const since = Date.now();
    let outcome = 'stopped';
    this.join(ask, first);
    logEvent('Waiting for room', { ...about, reason: first, ahead: this.line.indexOf(ask) });

    try {
      for (;;) {
        await setTimeout(retryMs, undefined, { signal });
        const needless = unneeded();

        if (needless !== undefined) {
          outcome = 'unneeded';

          return { answer: needless };
        }

        const isLast = Date.now() - since >= waitMs;

        // One that isn't in line has a sandbox that starts, whoever is first now.
        if (!isLast && !ask.isApart && this.line.includes(ask) && this.blocked(ask.workspaceId)) continue;
        const { answer, why, isOver } = await attempt();

        if (!why || isOver || isLast) {
          outcome = why ?? 'room';

          return { answer, why };
        }

        if (!this.line.includes(ask)) this.join(ask, why);
      }
    } finally {
      this.leave(ask);
      const waited = { ...about, outcome, ms: Date.now() - since };
      logEvent('Waited for room', waited, outcome in WAITS_FOR ? 'warn' : 'info');
    }
  }
}
