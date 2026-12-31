import { expect, type Page, test } from '@playwright/test';

/** Starts a sign-in, and returns the address that GitHub sends the browser back to. */
async function answer(page: Page) {
  const login = await page.request.get('/v1/auth/login', { maxRedirects: 0 });
  const state = new URL(login.headers().location ?? '').searchParams.get('state') ?? '';

  return `/v1/auth/callback/github?${new URLSearchParams({ code: 'yes', state }).toString()}`;
}

/** Signs in as a person does, but for GitHub's own page: the test brings back the answer that it would. */
async function signIn(page: Page) {
  await page.goto(await answer(page));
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

test('who is not signed in finds the way in', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  page.on('pageerror', (error) => problems.push(error.message));
  const closed = page.waitForEvent('websocket').then((socket) => socket.waitForEvent('close'));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'cloud-swe' })).toBeInViewport();
  await expect(page).toHaveTitle('cloud-swe');
  await closed;
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeInViewport({ ratio: 1 });
  const { scrollWidth, scrollHeight, clientWidth, clientHeight } = await page.evaluate(() => {
    const { scrollWidth, scrollHeight, clientWidth, clientHeight } = document.documentElement;

    return { scrollWidth, scrollHeight, clientWidth, clientHeight };
  });
  expect([scrollWidth, scrollHeight], 'nothing to scroll').toEqual([clientWidth, clientHeight]);
  expect(problems).toEqual([]);
});

test('the button signs in and leaves only the name, in the middle', async ({ page }) => {
  // GitHub's page, as a page of ours that sends the browser straight back.
  await page.route('**/v1/auth/login', async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body: `<meta http-equiv="refresh" content="0;url=${await answer(page)}">`,
    });
  });
  await page.goto('/');
  await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
  await expect(page.getByText('Signing you in…')).toBeVisible();
  await expect(page.locator('canvas')).toHaveCount(0);
  await expect(page).toHaveURL('/');
  const middle = await page.getByRole('heading', { name: 'cloud-swe' }).evaluate((heading) => {
    const { x, y, width, height } = heading.getBoundingClientRect();

    return [x + width / 2 - innerWidth / 2, y + height / 2 - innerHeight / 2].map(Math.round);
  });
  expect(middle.map(Math.abs)).toEqual([0, 0]);

  // The next visit never shows the login, not even while it connects.
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('canvas')) Object.assign(window, { sawLogin: true });
    }).observe(document, { childList: true, subtree: true });
  });
  const frames = framesOf(page);
  await page.reload();
  await expect.poll(() => frames.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => 'sawLogin' in window)).toBe(false);

  const { origin } = new URL(page.url());
  await page.request.post('/v1/auth/sign-out', { headers: { Origin: origin } });
  await page.reload();
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
});

test('the login ends as it should when the server is quicker than the page', async ({ page }) => {
  // On a first visit, because later the service worker has the page's code.
  await page.route('**/assets/routes-*.js', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.goto(await answer(page));
  await expect(page.getByText('Signing you in…')).toBeVisible();
  await expect(page.locator('canvas')).toHaveCount(0);
  await expect(page).toHaveURL('/');
});

test('who comes back without being signed in is told why, and can try again', async ({ page }) => {
  await page.goto('/v1/auth/callback/github?error=access_denied');
  await expect(page.getByText('You cancelled on GitHub.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute('href', '/v1/auth/login');
  await page.goto('/?sign-in=done');
  await expect(page.getByText('Allow cookies for this page')).toBeVisible();
});

test('a server that is gone is a message, for as long as it is', async ({ page }) => {
  let isUp = false;
  await page.routeWebSocket('**/v1/live', async (socket) => (isUp ? void socket.connectToServer() : socket.close()));
  await page.goto('/');
  const message = page.getByText('Can’t reach your server');
  await expect(message).toBeVisible({ timeout: 10_000 });
  isUp = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(message).toHaveCount(0);
});

test('an error without a place on the page is a message that can be put away', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'cloud-swe' })).toBeVisible();
  await page.evaluate(() => void Promise.reject(new Error('Nobody caught this')));
  // There is a second one, for screen readers only.
  const message = page.locator('p', { hasText: 'Nobody caught this' });
  await expect(message).toBeInViewport({ ratio: 1 });
  await page.getByLabel('Dismiss').click();
  await expect(message).toHaveCount(0);
});

test('what the browser only notes about its layout is not an error', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed.' }));
    window.dispatchEvent(new ErrorEvent('error', { error: new Error('A real one') }));
  });
  await expect(page.getByText('A real one').first()).toBeVisible();
  await expect(page.getByLabel('Dismiss')).toHaveCount(1);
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
