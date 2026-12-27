import { Effect } from 'effect';

/** Concurrent calls for one key share the first call's promise until it settles. */
export function singleFlight<T>() {
  const inFlight = new Map<string, Promise<T>>();

  return {
    run(key: string, task: () => Promise<T>): Promise<T> {
      const running = inFlight.get(key);

      if (running) return running;
      const started = task().finally(() => inFlight.delete(key));
      inFlight.set(key, started);

      return started;
    },
    has: (key: string) => inFlight.has(key),
    /** Once every call in flight now has settled, failed or not. */
    settled: async () => void (await Promise.allSettled(inFlight.values())),
  };
}

/**
 * Runs `work` to its end. An interruption aborts its signal and then waits for it, so whatever stopped a run knows that
 * nothing of it is still going on.
 */
export const settled = <A>(work: (signal: AbortSignal) => Promise<A>): Effect.Effect<A> =>
  Effect.suspend(() => {
    const controller = new AbortController();
    const done = work(controller.signal);

    return Effect.promise(() => done).pipe(
      Effect.onInterrupt(() => {
        controller.abort();

        return Effect.promise(() => done.catch(() => undefined));
      }),
    );
  });

/** Waits until `work` ends, however it does, or `ms` pass, after which it goes on by itself. */
export const waitAtMost = (ms: number, work: () => Promise<unknown>): Promise<void> =>
  Effect.tryPromise(work).pipe(Effect.timeout(ms), Effect.ignore, Effect.runPromise);

/** Waits for work that others share until `signal` aborts, which ends only the wait. */
export const untilAborted = <T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> =>
  Effect.runPromise(
    Effect.promise(() => work),
    { signal },
  );

/** Runs work one at a time for each key: a call waits for the one before it, failed or not. */
export function oneAtATime() {
  const last = new Map<string, Promise<unknown>>();

  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const turn = (last.get(key) ?? Promise.resolve()).then(work, work);
    last.set(key, turn);

    const over = () => {
      if (last.get(key) === turn) last.delete(key);
    };

    void turn.then(over, over);

    return turn;
  };
}
