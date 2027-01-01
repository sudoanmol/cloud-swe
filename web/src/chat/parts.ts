// What nearly every chat shows, each in a file of its own. The route asks for them together with the page.

export const loadTranscript = () => import('./transcript.tsx');
export const loadContextMeter = () => import('./context-meter.tsx');

export function preloadChat() {
  void loadTranscript();
  void loadContextMeter();
}
