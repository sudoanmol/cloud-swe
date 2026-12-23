import { Effect, Semaphore } from 'effect';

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
  };
}

/** Waits until `work` ends, however it does, or `ms` pass, after which it goes on by itself. */
export const waitAtMost = (ms: number, work: () => Promise<unknown>): Promise<void> =>
  Effect.tryPromise(work).pipe(Effect.timeout(ms), Effect.ignore, Effect.runPromise);

/** Runs work one at a time for each owner: a call waits for the one before it, failed or not. */
export function oneAtATime<Owner extends WeakKey>() {
  const locks = new WeakMap<Owner, Semaphore.Semaphore>();

  return <T>(owner: Owner, work: () => Promise<T>): Promise<T> => {
    const lock = locks.get(owner) ?? Semaphore.makeUnsafe(1);
    locks.set(owner, lock);

    return Effect.runPromise(lock.withPermit(Effect.promise(work)));
  };
}
