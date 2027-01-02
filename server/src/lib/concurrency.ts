import { type Duration, Effect, Fiber, Semaphore } from 'effect';

/** Runs a promise inside Effect while keeping its thrown error intact. */
export const tryAsync = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => error });

/** Runs an Effect until it settles, or rejects with `signal.reason` when `signal` aborts first. */
export async function runAbortable<A>(effect: Effect.Effect<A, unknown>, signal?: AbortSignal): Promise<A> {
  signal?.throwIfAborted();

  try {
    return await Effect.runPromise(effect, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

/** Waits `duration`, or rejects with `signal.reason` when `signal` aborts first. */
export const sleep = (duration: Duration.Input, signal?: AbortSignal): Promise<void> =>
  runAbortable(Effect.sleep(duration), signal);

/** A signal that aborts with a `TimeoutError` once `ms` pass. The one place the server asks for one directly. */
export const timeoutSignal = (ms: number): AbortSignal => AbortSignal.timeout(ms);

/** Concurrent calls for one key share the first call's fiber until it settles. */
export function singleFlight<T>() {
  const inFlight = new Map<string, Fiber.Fiber<T, unknown>>();

  return {
    run(key: string, task: () => Promise<T>): Promise<T> {
      const running = inFlight.get(key);

      if (running) return Effect.runPromise(Fiber.join(running));

      const fiber = tryAsync(task).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlight.get(key) === fiber) inFlight.delete(key);
          }),
        ),
        Effect.runFork,
      );

      if (fiber.pollUnsafe() === undefined) inFlight.set(key, fiber);

      return Effect.runPromise(Fiber.join(fiber));
    },
    has: (key: string) => inFlight.has(key),
    /** Once every call in flight now has settled, failed or not. */
    settled: () => Effect.runPromise(Effect.forEach([...inFlight.values()], Fiber.await, { discard: true })),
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
  const gates = new Map<string, { semaphore: Semaphore.Semaphore; waiting: number }>();

  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const gate = gates.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), waiting: 0 };
    gate.waiting++;
    gates.set(key, gate);

    return gate.semaphore.withPermit(tryAsync(work)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (--gate.waiting === 0 && gates.get(key) === gate) gates.delete(key);
        }),
      ),
      Effect.runPromise,
    );
  };
}
