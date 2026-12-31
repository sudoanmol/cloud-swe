import { expect, type Page, test } from '@playwright/test';

/** Signs in as a person does, but for GitHub's own page: the test brings back the answer that it would. */
async function signIn(page: Page) {
  const login = await page.request.get('/v1/auth/login', { maxRedirects: 0 });
  const state = new URL(login.headers().location ?? '').searchParams.get('state') ?? '';
  await page.goto(`/v1/auth/callback/github?${new URLSearchParams({ code: 'yes', state }).toString()}`);
  await expect(page).toHaveURL('/');
}

/** The live socket's frames, as text, from before the page opens. */
function framesOf(page: Page) {
  const frames: string[] = [];
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => frames.push(String(payload))));

  return frames;
}

const change = (page: Page, method: 'POST' | 'PATCH', path: string, body: object) =>
  page.evaluate(
    async ({ path, init }) => {
      const response = await fetch(path, init);

      return { status: response.status, text: await response.text() };
    },
    { path, init: { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } },
  );

test('the start page says cloud-swe, signed in or not', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  page.on('pageerror', (error) => problems.push(error.message));
  const closed = page.waitForEvent('websocket').then((socket) => socket.waitForEvent('close'));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'cloud-swe' })).toBeInViewport();
  await expect(page).toHaveTitle('cloud-swe');
  await closed;
  const { scrollWidth, scrollHeight, clientWidth, clientHeight } = await page.evaluate(() => {
    const { scrollWidth, scrollHeight, clientWidth, clientHeight } = document.documentElement;

    return { scrollWidth, scrollHeight, clientWidth, clientHeight };
  });
  expect([scrollWidth, scrollHeight], 'nothing to scroll').toEqual([clientWidth, clientHeight]);
  expect(problems).toEqual([]);
});

test('a change made on one device reaches the others by itself', async ({ browser }) => {
  const devices = await Promise.all(
    [1, 2].map(async () => {
      const page = await (await browser.newContext()).newPage();
      const frames = framesOf(page);
      await signIn(page);
      await expect.poll(() => frames.some((frame) => frame.includes('"snapshot"'))).toBe(true);

      return { page, frames };
    }),
  );

  const [first] = devices;
  if (!first) throw new Error('No device');
  const made = await change(first.page, 'POST', '/v1/sessions', { operationId: crypto.randomUUID() });
  expect(made.status, made.text).toBeLessThan(300);
  const { id } = JSON.parse(made.text).session;
  const title = `Renamed ${id}`;
  expect((await change(first.page, 'PATCH', `/v1/sessions/${id}`, { title })).status).toBe(200);

  for (const { page, frames } of devices) {
    await expect.poll(() => frames.some((frame) => frame.includes(title)), { timeout: 2_000 }).toBe(true);
    await page.context().close();
  }
});

test('an address without a page leads back, without a load', async ({ page }) => {
  await page.goto('/nowhere');
  await page.evaluate(() => Object.assign(window, { isSame: true }));
  await page.getByRole('link', { name: 'Go to the start' }).click();
  await expect(page.getByRole('heading', { name: 'cloud-swe' })).toBeVisible();
  expect(await page.evaluate(() => 'isSame' in window)).toBe(true);
});

test('it opens without a network once it was visited', async ({ page, browserName, context }) => {
  test.skip(browserName === 'webkit', 'Playwright cannot cut the network under a service worker in WebKit');
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'cloud-swe' })).toBeVisible();
});

test('it can be installed', async ({ page, request }) => {
  await page.goto('/');
  const manifest = await page.locator('link[rel=manifest]').getAttribute('href');
  const answer = await request.get(manifest ?? '');
  const { display, icons } = await answer.json();
  expect(display).toBe('standalone');
  for (const { src, type } of icons) expect((await request.get(src)).headers()['content-type'], src).toContain(type);
});
