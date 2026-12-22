/**
 * Path: server/src/concurrency.ts
 * Used by: server/src/sandbox/sync.ts, server/src/sessions/controller.ts, server/src/workspaces/{lifecycle,provision}.ts.
 * Purpose: Sharing one call between callers that ask for the same thing at once, and running work one at a time per owner.
 */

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

/** Runs work one at a time for each owner: a call waits for the one before it, failed or not. */
export function oneAtATime<Owner extends WeakKey>() {
  const locks = new WeakMap<Owner, Semaphore.Semaphore>();

  return <T>(owner: Owner, work: () => Promise<T>): Promise<T> => {
    const lock = locks.get(owner) ?? Semaphore.makeUnsafe(1);
    locks.set(owner, lock);

    return Effect.runPromise(lock.withPermit(Effect.promise(work)));
  };
}
