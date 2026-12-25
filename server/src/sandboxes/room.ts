import { setTimeout } from 'node:timers/promises';

import type { WorkspaceWait } from '@cloud-swe/protocol';

import { logEvent } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { isOwnTrouble, isShortage, type Shortage, WorkspaceError } from './errors.ts';
import type { WorkspaceState } from './provider.ts';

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
  /**
   * Whether the pause between two asks grows, for a provider that wants to be left alone. A sandbox that is refused again
   * and again then pauses alone, or it would hold up the others for long.
   */
  pauses: boolean;
  /** How long a sandbox is left alone after `MOST_STARTS` that came to nothing, and longer after each further one. */
  restMs: number;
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

/** What went wrong with one sandbox since it was last up. */
type Trouble = {
  starts: number;
  /** Whether nobody knows yet what came of its last start. */
  isNew: boolean;
  /** How often in a row it was refused though that may be because of it alone. */
  refused: number;
  /** Until when it is left alone, and what the provider said. That is missing when its starts came to nothing. */
  until: number;
  why?: Blocked;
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
// A start costs one of the provider's, so a sandbox that never comes up gets no more than these from one call.
const MOST_STARTS = 2;
// After further ones it rests for twice as long each time, up to this many times `restMs`, which is an hour.
const LONGEST_REST = 12;
// A sandbox that was refused so often in a row pauses alone from then on, and nobody waits for it.
const MOST_REFUSALS = 6;

/** Whether an answer may be about one sandbox only, which nobody can tell from it. The others are about the account. */
const mayBeAlone = (why: Blocked) => why === 'no_machine' || why === 'unavailable';

/**
 * The chats that wait until one provider can start their sandbox, first come, first served. Only the first one asks, and
 * what it hears holds for all, until it has heard too often what may be about its own sandbox only. Nothing was made or
 * woken for them, so asking again is safe. Nothing is stored: after a restart, the runs that go on ask again.
 */
export class RoomLine {
  /** Every ask under way, also the first of a chat, which isn't in line yet. */
  private readonly asks = new Set<Ask>();
  private readonly line: Ask[] = [];
  /** What the line waits for. */
  private why: Blocked = 'unavailable';
  /** How often in a row the provider turned somebody away, and until when nobody asks it again. */
  private pause = { times: 0, until: 0 };
  /** By workspace ID, the first and the last time that the provider had no machine for it, since it last started any. */
  private readonly noMachine = new Map<string, { since: number; last: number }>();
  /** By workspace ID. */
  private readonly troubles = new Map<string, Trouble>();
  private readonly settings: Settings;

  constructor(settings: Settings) {
    this.settings = settings;
  }

  /** What the chat's sandbox is waited for, if it is. */
  waitOf(workspaceId: string): WorkspaceWait | undefined {
    const ask = this.line.find((one) => one.workspaceId === workspaceId);

    if (!ask) return undefined;
    const { starts, isNew, ...own } = this.troubleOf(workspaceId);
    const isLeftAlone = this.isLeftAlone(workspaceId);
    const until = Math.max(own.until, this.pause.until);
    const why = (isLeftAlone && own.why) || this.why;
    const cameToNothing = this.settings.restMs > 0 && starts >= MOST_STARTS && !isNew && own.refused === 0;
    // Also in the moment between its rest and its next start.
    const isFailed = cameToNothing && (this.rests(workspaceId) || !this.blocked(workspaceId));

    return {
      for: isFailed ? 'sandbox' : WAITS_FOR[ask.isApart ? 'uncertain' : why],
      since: new Date(ask.since).toISOString(),
      ...(until > Date.now() && { nextTryAt: new Date(until).toISOString() }),
    };
  }

  private troubleOf(workspaceId: string): Trouble {
    return this.troubles.get(workspaceId) ?? { starts: 0, isNew: false, refused: 0, until: 0 };
  }

  private isLeftAlone(workspaceId: string): boolean {
    return Date.now() < this.troubleOf(workspaceId).until;
  }

  /** Why this sandbox, or a new one, may not be asked for now: another is ahead, or the provider wants to be left alone. */
  blocked(workspaceId?: string): Blocked | undefined {
    if (workspaceId && this.isLeftAlone(workspaceId)) {
      const { why } = this.troubleOf(workspaceId);

      if (why) return why;
    }

    // One that asks by its own clock holds up nobody while it asks either: an answer may take half a minute.
    const isInTurn = ({ workspaceId: one, isApart }: Ask) =>
      !isApart && !this.isLeftAlone(one) && (one === workspaceId || this.troubleOf(one).refused < MOST_REFUSALS);
    const first = this.line.find(isInTurn);
    const isBehind = first !== undefined && first.workspaceId !== workspaceId;

    return isBehind || Date.now() < this.pause.until ? this.why : undefined;
  }

  /** Whether this sandbox gets no start for now, because its last ones came to nothing. */
  rests(workspaceId: string): boolean {
    return this.isLeftAlone(workspaceId) && !this.troubleOf(workspaceId).why;
  }

  /**
   * Whether the provider has had no machine for longer than a moment, as far as anybody here knows. That must hold for
   * two sandboxes: it may have none for one because of that one.
   */
  isOutage(): boolean {
    const isLong = ({ since, last }: { since: number; last: number }) =>
      last - since >= LONGEST_PAUSE * this.settings.retryMs && Date.now() < Math.max(last, this.pause.until) + STALE_MS;

    return [...this.noMachine.values()].filter(isLong).length > 1;
  }

  /**
   * What the provider answered to a start: a shortage, or nothing when it starts one. Then the next in line may ask, since
   * a sandbox that takes long to come up holds up nobody else.
   */
  heard(workspaceId: string, failed: WorkspaceError | undefined) {
    if (!failed || isShortage(failed.reason)) this.wasAnswered(workspaceId);

    if (!failed) {
      this.pause = { times: 0, until: 0 };
      this.noMachine.clear();
      const { starts } = this.troubleOf(workspaceId);
      this.troubles.set(workspaceId, { starts: starts + 1, isNew: true, refused: 0, until: 0 });

      for (const ask of [...this.asks].filter((one) => one.workspaceId === workspaceId)) {
        ask.starts += 1;
        this.leave(ask);
      }
    } else if (isShortage(failed.reason)) {
      const now = Date.now();
      const wasOutage = this.isOutage();

      if (failed.reason === 'no_machine') {
        const known = this.noMachine.get(workspaceId);
        const isKnown = known && now < Math.max(known.last, this.pause.until) + STALE_MS;
        this.noMachine.set(workspaceId, { since: isKnown ? known.since : now, last: now });
      }

      this.turnedAway(workspaceId, failed.reason, failed.retryAfterMs);
      if (!wasOutage && this.isOutage()) this.settings.outage();
    }
  }

  /** Waits for a sandbox that has its start, and notes whether it came up. Returns the state it has then. */
  async untilUp(
    workspaceId: string,
    wait: () => Promise<WorkspaceState | WorkspaceError>,
  ): Promise<WorkspaceState | WorkspaceError> {
    const state = await this.aside(workspaceId, wait);
    this.saw(workspaceId, state);

    return state;
  }

  /** What a wait or a look found, which says whether the sandbox's last start came to something. */
  saw(workspaceId: string, state: WorkspaceState | WorkspaceError) {
    const trouble = this.troubleOf(workspaceId);
    // One that nobody could ask about, or log in to, may still come up from this start.
    const isOver = !(state instanceof WorkspaceError && isOwnTrouble(state));

    if (state === 'running') this.troubles.delete(workspaceId);
    else if (isOver && trouble.isNew) {
      const { starts } = trouble;
      const rest = this.settings.restMs * Math.min(2 ** (starts - MOST_STARTS), LONGEST_REST);
      const until = starts < MOST_STARTS ? 0 : Date.now() + rest;
      this.troubles.set(workspaceId, { ...trouble, isNew: false, until });
    }
  }

  /** Waits for what only one sandbox needs. Until that is over, its chat holds nobody up. */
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

  /** The provider said something about this sandbox, so nobody's silence goes on, but for those it says nothing of. */
  private wasAnswered(workspaceId: string) {
    const isMeant = (one: string) => one === workspaceId || this.troubleOf(one).refused < MOST_REFUSALS;
    for (const ask of this.asks) if (!ask.isApart && isMeant(ask.workspaceId)) ask.silentSince = undefined;
  }

  /** Nobody asks for a while, longer each time, or only this one doesn't, when it may be the reason. */
  private turnedAway(workspaceId: string, why: Blocked, retryAfterMs = 0) {
    const { retryMs, pauses, changed } = this.settings;
    const now = Date.now();

    // Another call for it was turned away in the same moment.
    if (this.isLeftAlone(workspaceId)) return;
    const { times: before, until } = now < this.pause.until + STALE_MS ? this.pause : { times: 0, until: 0 };
    // Several that asked at once were turned away once.
    const more = now < until ? 0 : 1;
    const trouble = this.troubleOf(workspaceId);
    const refused = pauses && mayBeAlone(why) ? trouble.refused + more : 0;
    const isAlone = refused >= MOST_REFUSALS;
    const times = isAlone ? refused : before + more;
    const ms = Math.max(retryAfterMs, retryMs * Math.min(2 ** (times - 1), LONGEST_PAUSE));

    if (isAlone) {
      this.troubles.set(workspaceId, { ...trouble, refused, until: now + ms, why });
      // The others needn't pay for what it heard until now. From here on it leaves their pause alone.
      if (trouble.refused < MOST_REFUSALS) this.pause = { times: 0, until: 0 };
    } else {
      this.why = why;
      this.pause = { times, until: pauses ? now + ms : 0 };
      if (refused !== trouble.refused) this.troubles.set(workspaceId, { ...trouble, refused });
    }

    for (const { sessionId } of this.line) changed(sessionId);
  }

  /** Puts a chat in line. One whose start came to nothing goes back to where it was. */
  private join(ask: Ask, why: TurnedAway) {
    if (this.line.length === 0 && Date.now() >= this.pause.until) this.why = why === 'uncertain' ? 'unavailable' : why;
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
    const isResting = this.rests(ask.workspaceId);
    ask.isApart = why === 'uncertain' && !isResting;

    // It got a start, and that failed. This says nothing of the provider.
    if (why && ask.starts > starts) return { answer, why, isOver: isResting || ask.starts >= MOST_STARTS };

    if (why === 'unavailable' && !wasBlocked) this.turnedAway(ask.workspaceId, why);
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
    let wasLeftAlone = false;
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

        const isLeftAlone = this.isLeftAlone(ask.workspaceId);
        // What it waits for is another thing now.
        if (wasLeftAlone && !isLeftAlone) this.settings.changed(ask.sessionId);
        wasLeftAlone = isLeftAlone;

        if (!isLast && isLeftAlone) {
          // Another call of the chat got the start that came to nothing, which took this one out of the line too.
          if (!this.line.includes(ask)) this.join(ask, first);
          continue;
        }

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
