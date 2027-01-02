import { isFault, isRefusal } from './api.ts';

const FIRST_MS = 800;
const LONGEST_MS = 30_000;
/** About two and a half seconds without an answer, in which most of what goes wrong is over. */
const LATE_AFTER = 2;

const asleep = new Set<() => void>();

/** Until some time has passed, or `askAgain`. */
const nap = (ms: number) =>
  new Promise<void>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      asleep.delete(wake);
      resolve();
    };

    const timer = setTimeout(wake, ms);
    asleep.add(wake);
  });

/** For when the server may be back: nobody waits for the next attempt then. */
export function askAgain() {
  for (const wake of asleep) wake();
}

window.addEventListener('online', askAgain);
// A phone stops a page that it puts away.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') askAgain();
});

type Options = {
  /** After this many attempts the last one's error is thrown. Without it there is no end. */
  most?: number;
  /** The same for attempts at which the server itself failed. One that often fails at a request won't do it any more. */
  mostFaults?: number;
  /** No answer came for a while. */
  onLate?: () => void;
};

/**
 * Asks until the server has answered, and throws only its no. For what asking again never does twice: a question, or a
 * request that the server knows by its ID.
 */
export async function untilAnswered<T>(
  ask: () => Promise<T>,
  options: Options = {},
  attempt = 1,
  faults = 0,
): Promise<T> {
  const { most, mostFaults, onLate } = options;

  try {
    return await ask();
  } catch (error) {
    const faultsNow = isFault(error) ? faults + 1 : faults;
    if (isRefusal(error) || attempt === most || faultsNow === mostFaults) throw error;
    if (attempt === LATE_AFTER) onLate?.();
    await nap(Math.min(LONGEST_MS, FIRST_MS * 2 ** (attempt - 1)));

    return untilAnswered(ask, options, attempt + 1, faultsNow);
  }
}
