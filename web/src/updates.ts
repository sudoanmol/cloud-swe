/**
 * Keeps the installed app at the server's version. The service worker fetches a new build by itself (worker/sw.ts), and
 * the page moves to it while nobody looks. Returns the check for a new build.
 */
export function keepUpdated(): () => void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return () => {};
  const { serviceWorker } = navigator;
  // The first worker takes over a page that already has its build.
  let isFirst = !serviceWorker.controller;
  let isOld = false;

  const move = () => {
    if (isOld && document.visibilityState === 'hidden') location.reload();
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
