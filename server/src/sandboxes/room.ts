import { setTimeout } from 'node:timers/promises';

import type { WorkspaceWait } from '@cloud-swe/protocol';

import { logEvent } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';
import { isShortage, type Shortage, type WorkspaceError } from './errors.ts';

/** A sandbox and the chat it belongs to. */
export type Place = { sessionId: string; workspaceId: string };

type Settings = {
  /** How often the first in line looks whether it may ask. */
  retryMs: number;
  /** How long any chat waits. */
  waitMs: number;
  /** Tells a chat's clients that it began or ended to wait, or waits for something else. */
  changed: (sessionId: string) => void;
  /** Called once when the provider stops having machines. */
  outage: () => void;
};

const WAITS_FOR = {
  no_memory: 'memory',
  no_machine: 'machine',
  no_starts: 'starts',
} satisfies Record<Shortage, WorkspaceWait['for']>;

// The pause after a refusal doubles up to this many times `retryMs`, which is a minute.
const LONGEST_PAUSE = 20;
// A shortage that nobody has heard of for this long says nothing about the present.
const STALE_MS = 10 * 60_000;

/**
 * The chats that wait until one provider can start their sandbox, first come, first served. Nothing was made or woken for
 * them, so asking again is safe. Nothing is stored: after a restart, the runs that go on ask again.
 */
export class RoomLine {
  private readonly line: (Place & { why: Shortage; since: number })[] = [];
  /** The refusals since the last start: why, how many, and until when nobody asks. */
  private refused: { why: Shortage; times: number; until: number } | undefined;
  private readonly settings: Settings;

  constructor(settings: Settings) {
    this.settings = settings;
  }

  /** What the chat's sandbox is waited for, if it is. */
  waitOf(workspaceId: string): WorkspaceWait | undefined {
    const [first] = this.line;
    const place = this.line.find((one) => one.workspaceId === workspaceId);

    if (!first || !place) return undefined;
    const until = this.refused?.until ?? 0;

    return {
      for: WAITS_FOR[first.why],
      since: new Date(place.since).toISOString(),
      ...(until > Date.now() && { nextTryAt: new Date(until).toISOString() }),
    };
  }

  /** Why this sandbox, or a new one, may not be asked for now: another is ahead, or the provider wants to be left alone. */
  blocked(workspaceId?: string): Shortage | undefined {
    const [first] = this.line;

    if (first && first.workspaceId !== workspaceId) return first.why;

    return this.refused && Date.now() < this.refused.until ? this.refused.why : undefined;
  }

  /** Whether the provider has no machines, as far as anybody here knows. */
  isOutage(): boolean {
    return this.refused?.why === 'no_machine' && Date.now() < this.refused.until + STALE_MS;
  }

  /**
   * What the provider answered to a start. Once it starts one, the next in line may ask: a sandbox that takes long to
   * come up holds up nobody else.
   */
  heard(workspaceId: string, failed: WorkspaceError | undefined) {
    const why = failed?.reason;

    if (isShortage(why)) {
      const { retryMs, outage, changed } = this.settings;
      const wasOutage = this.isOutage();
      const { times: before, until } =
        this.refused && Date.now() < this.refused.until + STALE_MS ? this.refused : { times: 0, until: 0 };
      // Several that asked at once were refused once.
      const times = Date.now() < until ? before : before + 1;
      const pause = Math.max(failed?.retryAfterMs ?? 0, retryMs * Math.min(2 ** (times - 1), LONGEST_PAUSE));
      // Our own server never says how long: it may have memory again at any moment.
      this.refused = { why, times, until: failed?.retryAfterMs === undefined ? 0 : Date.now() + pause };
      const [first] = this.line;
      if (first) first.why = why;
      for (const { sessionId } of this.line) changed(sessionId);
      if (!wasOutage && this.isOutage()) outage();
    } else if (!failed) {
      this.refused = undefined;
      for (const place of this.line.filter((one) => one.workspaceId === workspaceId)) this.leave(place);
    }
  }

  private leave(place: Place) {
    const at = this.line.findIndex((one) => one === place);

    if (at < 0) return;
    this.line.splice(at, 1);
    this.settings.changed(place.sessionId);
  }

  /**
   * Asks for a sandbox, and while it can't start, again and again: until it can, `signal` aborts or `waitMs` pass.
   * `attempt` must refuse when it may not ask (`blocked`).
   */
  async ask<T>(
    place: Place,
    attempt: () => Promise<T>,
    shortage: (answer: T) => Shortage | undefined,
    signal?: AbortSignal,
  ): Promise<T> {
    const first = await attempt();
    const why = shortage(first);

    if (!why) return first;

    return tracedWake(place.sessionId, 'wait', () => this.wait(place, why, attempt, shortage, signal), shortage);
  }

  private async wait<T>(
    { sessionId, workspaceId }: Place,
    why: Shortage,
    attempt: () => Promise<T>,
    shortage: (answer: T) => Shortage | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const { retryMs, waitMs, changed } = this.settings;
    // Each call of a chat has a place of its own, so one that stops waiting takes nothing from the others.
    const place = { sessionId, workspaceId, why, since: Date.now() };
    const about = { chat: sessionId, sandbox: workspaceId };
    let outcome = 'stopped';
    this.line.push(place);
    changed(sessionId);
    logEvent('Waiting for room', { ...about, reason: why, ahead: this.line.length - 1 });

    try {
      for (;;) {
        await setTimeout(retryMs, undefined, { signal });
        const isLast = Date.now() - place.since >= waitMs;

        // One that has left the line has a sandbox that starts, whoever is first in it now.
        if (!isLast && this.line.includes(place) && this.blocked(workspaceId)) continue;
        const answer = await attempt();
        const refused = shortage(answer);

        if (!refused || isLast) {
          outcome = refused ?? 'room';

          return answer;
        }

        place.why = refused;
        // It had left the line when the provider began to start it, and that came to nothing.
        if (!this.line.includes(place)) this.line.push(place);
      }
    } finally {
      this.leave(place);
      const waited = { ...about, outcome, ms: Date.now() - place.since };
      logEvent('Waited for room', waited, isShortage(outcome) ? 'warn' : 'info');
    }
  }
}
