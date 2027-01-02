// Work the server repeats on a timer. Nothing about a job is stored: after a restart, whoever owns the work it was
// doing starts it again.

import { Clock, Deferred, Effect, Exit, Fiber } from 'effect';

import { tryAsync } from './concurrency.ts';
import { logFault } from './errors.ts';

export class Job {
  readonly #name: string;
  readonly #step: () => Promise<boolean>;
  readonly #everyMs: number;
  readonly #firstAfterMs: number;
  #fiber: Fiber.Fiber<void> | undefined;
  #waiting: { at: number; wake: Deferred.Deferred<void> } | undefined;
  #nextDelay: number | undefined;
  // Asked for again while a step runs, so another follows whatever that step returns.
  #again = false;
  #stopped = false;

  /** `step` returns whether to run again after `everyMs`. The first run waits `firstAfterMs` (`everyMs` by default). */
  constructor(options: { name: string; step: () => Promise<boolean>; everyMs: number; firstAfterMs?: number }) {
    this.#name = options.name;
    this.#step = options.step;
    this.#everyMs = options.everyMs;
    this.#firstAfterMs = options.firstAfterMs ?? options.everyMs;
  }

  /** Makes sure the step runs within `firstAfterMs`. Asking again changes nothing. */
  watch(): void {
    if (this.#stopped) return;

    if (!this.#fiber) {
      this.#fiber = Effect.runFork(this.#loop(this.#firstAfterMs));

      return;
    }

    if (!this.#waiting) {
      this.#again = true;

      return;
    }

    if (Effect.runSync(Clock.currentTimeMillis) + this.#firstAfterMs < this.#waiting.at) {
      this.#nextDelay = this.#firstAfterMs;
      Deferred.doneUnsafe(this.#waiting.wake, Exit.void);
    }
  }

  /** Whether a run is planned or going on. */
  get active(): boolean {
    return this.#fiber !== undefined;
  }

  /** Runs the step no more, and waits for one that is running. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const fiber = this.#fiber;
    if (fiber) await Effect.runPromise(Fiber.interrupt(fiber));
  }

  #loop(initialDelay: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      let delay: number | undefined = initialDelay;

      while (delay !== undefined && !this.#stopped) {
        const wake = Deferred.makeUnsafe<void>();
        const now = yield* Clock.currentTimeMillis;
        this.#waiting = { at: now + delay, wake };
        this.#nextDelay = undefined;
        yield* Effect.raceFirst(Effect.sleep(delay), Deferred.await(wake)).pipe(
          Effect.ensuring(Effect.sync(() => void (this.#waiting = undefined))),
        );

        if (this.#nextDelay !== undefined) {
          delay = this.#nextDelay;
          continue;
        }

        const more = yield* Effect.uninterruptible(this.#run());
        const repeat = this.#again;
        this.#again = false;
        delay = this.#delayFor(repeat, more);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => void (this.#fiber = undefined))));
  }

  #delayFor(repeat: boolean, more: boolean): number | undefined {
    if (repeat) return this.#firstAfterMs;

    return more ? this.#everyMs : undefined;
  }

  // An unreachable sandbox or provider must not end the job. A step that fails every time is logged on each try, so it
  // can't loop unseen.
  #run(): Effect.Effect<boolean> {
    return tryAsync(() => this.#step()).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          // Whoever stopped the job may have cut its step short.
          if (!this.#stopped) logFault(`Job ${this.#name} failed`, cause);

          return true;
        }),
      ),
    );
  }
}
