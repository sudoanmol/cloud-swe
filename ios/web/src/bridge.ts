/**
 * Path: ios/web/src/bridge.ts
 * Used by: ios/web/src/{diff-list,main} modules
 * Purpose: Sends the app the page's events through the `codeViewer` script message handler.
 */

export type PageEvent =
  | { type: 'loaded' }
  | { type: 'rendered' }
  | { type: 'toggle'; path: string }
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
