// Says something from anywhere in the app. What shows it (toasts.tsx) is large, so it comes right after the page, and what
// was said before that waits for it.

import type { ToastManager } from '@base-ui/react/toast';

type Act = (toasts: ToastManager) => void;

let shown: ToastManager | undefined;
const waiting: Act[] = [];

const toast = (act: Act) => (shown ? act(shown) : void waiting.push(act));

/** From here on they show. */
export function showToasts(toasts: ToastManager) {
  shown = toasts;
  for (const act of waiting.splice(0)) act(toasts);
}

/**
 * For an error that no part of the page has a place for. One that has, shows it there. The same words show once: a server
 * that stumbles fails everything that the page asks for.
 */
export const showError = (error: unknown) => {
  const title = error instanceof Error ? error.message : 'Something went wrong.';
  toast((toasts) => toasts.add({ id: title, title, priority: 'high' }));
};

const UNREACHABLE = 'unreachable';

/** Stays until the server answers again. */
export function showReachable(isReachable: boolean) {
  toast((toasts) =>
    isReachable
      ? toasts.close(UNREACHABLE)
      : toasts.add({
          id: UNREACHABLE,
          title: 'Can’t reach your server',
          description: 'Is this device on your tailnet? Trying again…',
          timeout: 0,
        }),
  );
}
