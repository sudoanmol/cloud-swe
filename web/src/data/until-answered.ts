import { isRefusal } from './api.ts';

const FIRST_MS = 800;
const LONGEST_MS = 30_000;
/** About two and a half seconds without an answer, in which most of what goes wrong is over. */
const LATE_AFTER = 2;

const asleep = new Set<() => void>();

/** Until some time has passed, or the page is shown again or has its network back: a phone stops a page it puts away. */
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

function wakeAll() {
  if (document.visibilityState !== 'visible') return;
  for (const wake of asleep) wake();
}

window.addEventListener('online', wakeAll);
document.addEventListener('visibilitychange', wakeAll);

type Options = {
  /** After this many attempts the last one's error is thrown. Without it there is no end. */
  most?: number;
  /** No answer came for a while. */
  onLate?: () => void;
};

/**
 * Asks until the server has answered, and throws only its no. For a request that the server knows by its ID, so that
 * asking again never does it twice.
 */
export async function untilAnswered<T>(ask: () => Promise<T>, { most, onLate }: Options = {}, attempt = 1): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (isRefusal(error) || attempt === most) throw error;
    if (attempt === LATE_AFTER) onLate?.();
    await nap(Math.min(LONGEST_MS, FIRST_MS * 2 ** (attempt - 1)));

    return untilAnswered(ask, { most, onLate }, attempt + 1);
  }
}
