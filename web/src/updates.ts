/** What a person has begun on the page: something open, a picked answer, or words in a field that keeps none of them. */
const BEGUN = [
  '[data-begun]',
  // A toast is one to a screen reader.
  ':is([role=dialog], [role=alertdialog]):not([data-toast])',
  ':checked',
  ':is(input, textarea)[placeholder]:not(:placeholder-shown, [data-kept])',
].join(', ');

const held = [() => document.querySelector(BEGUN) !== null];

/** Keeps the page while something goes on that a reload would lose and that the page doesn't show. */
export const stayWhile = (isAtWork: () => boolean) => void held.push(isAtWork);

/**
 * Keeps the installed app at the server's version. The service worker fetches a new build by itself (worker/sw.ts), and
 * the page moves to it while nobody looks and nothing would be lost. Returns the check for a new build.
 */
export function keepUpdated(): () => void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return () => {};
  const { serviceWorker } = navigator;
  // The first worker takes over a page that already has its build.
  let isFirst = !serviceWorker.controller;
  let isOld = false;

  const move = () => {
    if (isOld && document.visibilityState === 'hidden' && !held.some((isAtWork) => isAtWork())) location.reload();
  };

  serviceWorker.addEventListener('controllerchange', () => {
    isOld = !isFirst;
    isFirst = false;
    move();
  });
  document.addEventListener('visibilitychange', move);
  // After the page's own files, which matter more. One that can't be registered leaves a website that works.
  window.addEventListener('load', () => void serviceWorker.register('/sw.js').catch(() => {}));

  return () =>
    void serviceWorker
      .getRegistration()
      .then((registration) => registration?.update())
      .catch(() => {});
}
