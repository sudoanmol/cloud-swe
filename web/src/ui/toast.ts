import { Toast } from '@base-ui/react/toast';

/** What `Toasts` shows, from anywhere in the app. */
export const toasts = Toast.createToastManager();

/** For an error that no part of the page has a place for. One that has, shows it there. */
export const showError = (error: unknown) =>
  void toasts.add({
    title: 'Something went wrong',
    description: error instanceof Error ? error.message : undefined,
    priority: 'high',
  });

const UNREACHABLE = 'unreachable';

/** Stays until the server answers again. */
export function showReachable(isReachable: boolean) {
  if (isReachable) return toasts.close(UNREACHABLE);
  toasts.add({
    id: UNREACHABLE,
    title: 'Can’t reach your server',
    description: 'Is this device on your tailnet? Trying again…',
    timeout: 0,
  });
}
