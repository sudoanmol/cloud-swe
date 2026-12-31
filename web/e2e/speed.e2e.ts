import { expect, test } from '@playwright/test';

/** What three of four visits have to stay under. A slow phone on a slow network stands in for them here. */
const LIMITS = { largestPaintMs: 2_500, layoutShift: 0.1, navigationMs: 200 };

test('a first visit on a slow phone shows the page in time, and nothing in it jumps', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can be slowed down and measures these');
  const tools = await page.context().newCDPSession(page);
  await tools.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await tools.send('Network.enable');
  // Lighthouse's slow 4G.
  await tools.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  });
  await page.goto('/');
  await expect(page.getByRole('heading')).toBeVisible();

  const measured = await page.evaluate(async () => {
    const read = (type: string) =>
      new Promise<PerformanceEntry[]>((resolve) => {
        new PerformanceObserver((list) => resolve(list.getEntries())).observe({ type, buffered: true });
        setTimeout(() => resolve([]), 1_000);
      });

    const shifts = (await read('layout-shift')) as (PerformanceEntry & { value: number })[];

    return {
      largestPaintMs: (await read('largest-contentful-paint')).at(-1)?.startTime ?? Infinity,
      layoutShift: shifts.reduce((sum, { value }) => sum + value, 0),
    };
  });

  test.info().annotations.push({ type: 'measured', description: JSON.stringify(measured) });
  expect(measured.largestPaintMs).toBeLessThan(LIMITS.largestPaintMs);
  expect(measured.layoutShift).toBeLessThan(LIMITS.layoutShift);
});

test('a page whose code is loaded shows at once', async ({ page }) => {
  await page.goto('/nowhere');
  const link = page.getByRole('link', { name: 'Go to the start' });
  // Pointing at it loads the page's code.
  const code = page.waitForResponse(/\/assets\/routes-.*\.js$/);
  await link.focus();
  await code;

  const took = await link.evaluate(
    (element: HTMLElement) =>
      new Promise<number>((resolve) => {
        const since = performance.now();
        new MutationObserver((_changes, observer) => {
          if (!document.querySelector('h1')) return;
          observer.disconnect();
          requestAnimationFrame(() => resolve(performance.now() - since));
        }).observe(document.body, { childList: true, subtree: true });
        element.click();
      }),
  );

  test.info().annotations.push({ type: 'measured', description: `${took.toFixed(0)} ms` });
  expect(took).toBeLessThan(LIMITS.navigationMs);
});
