import { type ComponentType, lazy } from 'react';

type Load = () => Promise<unknown>;

const ahead: Load[] = [];

/** A component with a file of its own. Its code is there before anyone asks for it, and never holds up the first page. */
// oxlint-disable-next-line typescript/no-explicit-any -- as `lazy` has it, or the props would be lost.
export function part<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  ahead.push(load);

  return lazy(load);
}

// Safari has no `requestIdleCallback`.
const idle = () =>
  new Promise<void>((resolve) => {
    if ('requestIdleCallback' in window) requestIdleCallback(() => resolve(), { timeout: 1000 });
    else setTimeout(resolve, 30);
  });

/**
 * Loads the code of every page and then of every part that they name, so that a press never waits for it. One after
 * another while nothing else goes on, because running it takes a moment too.
 */
export async function loadAhead(pages: readonly Load[]) {
  ahead.unshift(...pages);

  // A part can bring others, which come to the end of the list.
  for (const load of ahead) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one at a time is the point.
    await idle();
    // Without a network now, it is asked for again when it is needed.
    await load().catch(() => undefined);
  }
}
