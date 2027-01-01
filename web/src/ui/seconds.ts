import { useSyncExternalStore } from 'react';

const SECOND = 1000;

function eachSecond(changed: () => void) {
  const timer = setInterval(changed, SECOND / 4);

  return () => clearInterval(timer);
}

const thisSecond = () => Math.floor(Date.now() / SECOND) * SECOND;

/** The time, to the second, which goes on by itself. Each part that uses it is drawn again every second. */
export const useSeconds = () => useSyncExternalStore(eachSecond, thisSecond);
