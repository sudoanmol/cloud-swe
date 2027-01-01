// The parts of a chat that are large, each a file of its own. The route asks for the first ones with the page.

export const loadTranscript = () => import('./transcript.tsx');
export const loadAsk = () => import('./ask.tsx');
export const loadChanges = () => import('./changes.tsx');
export const preloadChanges = () => void loadChanges();

/** What nearly every chat shows. */
export function preloadChat() {
  void loadTranscript();
}
