/**
 * Path: ios/web/src/bridge.ts
 * Used by: ios/web/src/{diff-list,main} modules
 * Purpose: Sends the app the page's events through the `codeViewer` script message handler.
 */

export type PageEvent =
  | { type: 'loaded' }
  | { type: 'rendered'; seq: number }
  | { type: 'toggle'; path: string }
  | { type: 'mark'; name: string; at: number }
  | { type: 'error'; message: string };

interface MessageHandler {
  postMessage(message: PageEvent): void;
}

declare global {
  interface Window {
    webkit?: { messageHandlers?: { codeViewer?: MessageHandler } };
  }
}

export function post(event: PageEvent): void {
  window.webkit?.messageHandlers?.codeViewer?.postMessage(event);
}

// A point on the way to the first draw, which the app logs with its own marks to time an open.
export function mark(name: string): void {
  post({ type: 'mark', name, at: Math.round(performance.now()) });
}
