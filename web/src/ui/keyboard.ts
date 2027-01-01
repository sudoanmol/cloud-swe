/** Less than the bar that iOS shows alone when a real keyboard is connected. */
const LEAST = 40;

/**
 * Keeps the app above a phone's keyboard, which is laid over the page: iOS would push the whole page up for it, and its
 * head out of sight. Sets the lengths of base.css for as long as the keyboard is there.
 */
export function stayAboveKeyboard() {
  const view = window.visualViewport;
  if (!view) return;
  const page = document.documentElement;

  const fit = () => {
    // Two fingers that zoom in make it smaller too.
    if (view.scale > 1) return;
    const covered = page.clientHeight - view.height;

    if (covered < LEAST) {
      for (const name of ['--screen', '--below', '--keyboard']) page.style.removeProperty(name);
    } else {
      page.style.setProperty('--screen', `${view.height}px`);
      page.style.setProperty('--below', '0px');
      page.style.setProperty('--keyboard', `${covered}px`);
    }

    // Only the setup is a page that scrolls.
    if (page.scrollHeight <= page.clientHeight && (view.offsetTop > 0 || window.scrollY > 0)) window.scrollTo(0, 0);
  };

  view.addEventListener('resize', () => {
    fit();
    // What holds the field is less high now, and may end above it.
    if (page.style.getPropertyValue('--keyboard')) document.activeElement?.scrollIntoView({ block: 'nearest' });
  });
  view.addEventListener('scroll', fit);
  window.addEventListener('scroll', fit);
}
