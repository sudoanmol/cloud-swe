import { setTimeout } from 'node:timers/promises';

import type { Env } from '../env.ts';
import { logEvent } from '../lib/errors.ts';
import { tracedWake } from '../telemetry.ts';

/** A sandbox and the chat it belongs to. */
export type Place = { sessionId: string; workspaceId: string };

/** Why an ask got no sandbox. Asking again may get one, unless nobody needs it any more. */
export type TurnedAway = 'no_room' | 'unavailable' | 'unneeded';

/**
 * The chats whose sandbox our own server has no memory for, first come, first served. Its `no_memory` means that nothing
 * was made or woken, so asking again is safe. Nothing is stored: after a restart, the runs that go on ask again.
 */
export class RoomLine {
  private readonly line: Place[] = [];
  private readonly env: Pick<Env, 'ROOM_RETRY_MS' | 'ROOM_WAIT_MS'>;
  private readonly changed: (sessionId: string) => void;

  /** `changed` tells a chat's clients that it began or ended to wait. */
  constructor(env: Pick<Env, 'ROOM_RETRY_MS' | 'ROOM_WAIT_MS'>, changed: (sessionId: string) => void) {
    this.env = env;
    this.changed = changed;
  }

  /** Whether the chat's sandbox is waited for. */
  waits(workspaceId: string): boolean {
    return this.line.some((place) => place.workspaceId === workspaceId);
  }

  /** Whether this sandbox may be asked for now: nobody else is ahead of it. */
  mayAsk(workspaceId: string): boolean {
    const [first] = this.line;

    return !first || first.workspaceId === workspaceId;
  }

  /**
   * Asks for a sandbox, and while there is no room for it, again and again: until there is, `signal` aborts or
   * `ROOM_WAIT_MS` pass. A server that doesn't answer for a moment costs nobody a place. After a tenth of the time it
   * does, because a sandbox that can't start would keep the others waiting. `attempt` must refuse when it may not ask
   * (`mayAsk`).
   */
  async ask<T>(
    place: Place,
    attempt: () => Promise<T>,
    turnedAway: (answer: T) => TurnedAway | undefined,
    signal?: AbortSignal,
  ): Promise<T> {
    const first = await attempt();

    if (turnedAway(first) !== 'no_room') return first;

    return tracedWake(place.sessionId, 'wait', () => this.wait(place, attempt, turnedAway, signal), turnedAway);
  }

  private async wait<T>(
    { sessionId, workspaceId }: Place,
    attempt: () => Promise<T>,
    turnedAway: (answer: T) => TurnedAway | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    // Each call of a chat has a place of its own, so one that stops waiting takes nothing from the others.
    const place = { sessionId, workspaceId };
    const since = Date.now();
    let answered = since;
    let outcome = 'stopped';
    this.line.push(place);
    this.changed(sessionId);
    logEvent('Waiting for room', { chat: sessionId, sandbox: workspaceId, ahead: this.line.length - 1 });

    try {
      for (;;) {
        await setTimeout(this.env.ROOM_RETRY_MS, undefined, { signal });
        const answer = await attempt();
        const refused = turnedAway(answer);
        const now = Date.now();
        if (refused === 'no_room') answered = now;
        const isLate = now - since >= this.env.ROOM_WAIT_MS || now - answered >= this.env.ROOM_WAIT_MS / 10;

        if (refused && refused !== 'unneeded' && !isLate) continue;
        outcome = refused ?? 'room';

        return answer;
      }
    } finally {
      this.line.splice(this.line.indexOf(place), 1);
      this.changed(sessionId);
      const waited = { chat: sessionId, sandbox: workspaceId, outcome, ms: Date.now() - since };
      logEvent('Waited for room', waited, outcome === 'no_room' || outcome === 'unavailable' ? 'warn' : 'info');
    }
  }
}
