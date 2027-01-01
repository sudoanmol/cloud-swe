import { expect, type Locator, type Page, test } from '@playwright/test';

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
  await expect(page.getByRole('link', { name: 'New chat' }).first()).toBeVisible();
  await expect(page.locator('canvas')).toHaveCount(0);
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

test('the button signs in, and the app is there once the login is gone', async ({ page }) => {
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
  await expect(page.getByRole('navigation', { name: 'Chats' })).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Sign out octo' })).toBeInViewport({ ratio: 1 });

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
  await page.route('**/assets/_in-*.js', async (route) => {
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

/** Makes a chat and says something to it, as another device would. */
async function say(page: Page, text: string, repo?: string) {
  const made = await change(page, 'POST', '/v1/sessions', {
    operationId: crypto.randomUUID(),
    ...(repo && { repo: { url: `https://github.com/octo/${repo}` } }),
  });
  expect(made.status, made.text).toBeLessThan(300);
  const { id, activeConversationId } = JSON.parse(made.text).session;
  const sent = await change(page, 'POST', `/v1/sessions/${id}/conversations/${activeConversationId}/messages`, {
    operationId: crypto.randomUUID(),
    mode: 'steer',
    text,
  });
  expect(sent.status, sent.text).toBeLessThan(300);

  return id as string;
}

const shelf = (page: Page, name: string) => page.getByRole('region', { name });
const row = (page: Page, text: string) => page.getByRole('listitem').filter({ hasText: text });

test('chats are sorted by what they need, and settling one keeps it until it is deleted', async ({
  page,
  isMobile,
}) => {
  await signIn(page);
  const mark = crypto.randomUUID().slice(0, 8);
  await say(page, `${mark} ask me`);
  await say(page, `${mark} take long`);
  await say(page, `${mark} be quick`);
  await expect(shelf(page, 'Needs you').getByText(`About ${mark} ask me`)).toBeVisible();
  await expect(row(page, `${mark} ask me`)).toContainText('Question');
  await expect(shelf(page, 'Working').getByText(`About ${mark} take long`)).toBeVisible();
  const quick = row(page, `${mark} be quick`);
  await expect(shelf(page, 'Needs you').getByText(`About ${mark} be quick`)).toBeVisible();
  // The buttons of a row are for who has a pointer.
  if (isMobile) return;

  await quick.hover();
  await quick.getByRole('button', { name: 'Settle' }).click();
  await expect(quick).toHaveCount(0);
  await shelf(page, 'Settled').getByRole('button', { name: 'Settled' }).click();
  await page.reload();
  const settled = shelf(page, 'Settled').getByText(`About ${mark} be quick`);
  await expect(settled).toBeVisible();
  await quick.hover();
  await quick.getByRole('button', { name: 'Move back' }).click();
  await expect(shelf(page, 'Needs you').getByText(`About ${mark} be quick`)).toBeVisible();

  await quick.hover();
  await quick.getByRole('button', { name: 'Settle' }).click();
  await expect(settled).toBeVisible();
  await quick.hover();
  await quick.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(settled).toBeVisible();
  await quick.hover();
  await quick.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete chat' }).click();
  await expect(settled).toHaveCount(0);
});

test('the filter, the sidebar and what was written are as they were left', async ({ page, isMobile }) => {
  await signIn(page);
  const mark = crypto.randomUUID().slice(0, 8);
  await say(page, `${mark} payments`, 'payments-api');
  await say(page, `${mark} website`, 'website');
  await expect(row(page, `${mark} website`)).toBeVisible();
  await page.getByRole('button', { name: /^Filter by repository:/ }).click();
  await page.getByRole('menuitemradio', { name: 'octo/payments-api' }).click();
  await expect(row(page, `${mark} website`)).toHaveCount(0);
  await page.reload();
  await expect(row(page, `${mark} payments`)).toBeVisible();
  await expect(row(page, `${mark} website`)).toHaveCount(0);

  await page.getByRole('link', { name: 'New chat' }).first().click();
  const list = page.getByRole('navigation', { name: 'Chats' });
  const field = page.getByRole('textbox', { name: 'Describe a task' });
  await field.fill('Half a thought');
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  if (!isMobile) await page.getByRole('button', { name: 'Close the sidebar' }).click();
  await expect(list).toBeHidden();
  await page.reload();
  await expect(field).toHaveValue('Half a thought');
  await expect(list).toBeHidden();
  if (isMobile) await page.getByRole('link', { name: 'All chats' }).click();
  else await page.keyboard.press('ControlOrMeta+b');
  await expect(list).toBeVisible();
});

test('a chat is found by what was said in it', async ({ page }) => {
  await signIn(page);
  const mark = crypto.randomUUID().slice(0, 8);
  await say(page, `${mark} the needle`);
  await expect(row(page, `${mark} the needle`)).toBeVisible();
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('combobox', { name: 'Search chats' }).fill(mark);
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option')).toContainText(`About ${mark} the needle`);
});

test('on a phone, one line says where to work and opens all of it', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'A computer has room for a button each.');
  await signIn(page);
  await page.goto('/new');
  await page.getByRole('button', { name: 'Where to work: No repository' }).click();
  const sheet = page.getByRole('dialog', { name: 'Where to work' });
  await expect(sheet.getByText('Branch')).toHaveCount(0);
  await sheet.getByRole('combobox', { name: 'Repository: No repository' }).click();
  await page.getByRole('option', { name: 'octo/payments-api' }).click();
  await sheet.getByRole('combobox', { name: 'Branch: main' }).click();
  await page.getByRole('option', { name: 'fix/webhooks' }).click();
  await expect(sheet.getByRole('combobox', { name: 'Branch: fix/webhooks' })).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Where to work: payments-api, fix/webhooks' })).toBeVisible();

  // The branch gives way to the repository's name.
  await page.evaluate(() => {
    const choice = { url: 'https://github.com/octo/a_repository_with_a_name', branch: 'feature/with-a-long-name-too' };
    localStorage.setItem('repo', JSON.stringify(choice));
  });

  await page.reload();
  const line = page.getByRole('button', { name: /^Where to work: a_repository_with_a_name/ });
  const isCut = (text: string) => line.getByText(text).evaluate((name) => name.scrollWidth > name.clientWidth);
  await expect(line).toBeVisible();
  expect(await isCut('a_repository_with_a_name')).toBe(false);
  expect(await isCut('feature/with-a-long-name-too')).toBe(true);
});

test('a pasted .env fills an environment, whose network secrets never come back', async ({ page, isMobile }) => {
  await signIn(page);
  await page.goto('/new');
  const name = `env-${crypto.randomUUID().slice(0, 8)}`;
  // On a phone it is one of the rows behind one line.
  if (isMobile) await page.getByRole('button', { name: /^Where to work:/ }).click();
  await page.getByRole('button', { name: /^Environment:/ }).click();
  await page.getByRole('menuitem', { name: 'New environment' }).click();
  const form = page.getByRole('dialog', { name: 'New environment' });
  await form.getByLabel('Name', { exact: true }).first().fill(name);

  await form
    .getByLabel('Name', { exact: true })
    .nth(1)
    .evaluate((input) => {
      const data = new DataTransfer();
      data.setData('text', '# keys\nTOKEN=secret-one\nexport MODE="secret two" # why');
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });

  await expect(form.getByLabel('Value of TOKEN')).toHaveValue('secret-one');
  await expect(form.getByLabel('Value of MODE')).toHaveValue('secret two');
  await form.getByRole('button', { name: 'Kind of TOKEN: Normal' }).click();
  await page.getByRole('menuitemradio', { name: /^Network/ }).click();
  await expect(form.getByRole('button', { name: 'Kind of TOKEN: Network' })).toBeVisible();
  await form.getByRole('button', { name: 'Create environment' }).click();
  await expect(form).toHaveCount(0);
  const picked = isMobile ? `Where to work: No repository, ${name}` : `Environment: ${name}`;
  await expect(page.getByRole('button', { name: picked })).toBeVisible();

  const kept = await page.evaluate(async () => (await fetch('/v1/environments')).text());
  expect(kept).toContain('TOKEN');
  expect(kept).toContain('secret two');
  expect(kept).not.toContain('secret-one');
});

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Pastes a text, or drops files, as the browser would hand them over. */
const give = (target: Locator, how: 'paste' | 'drop', { text, name }: { text?: string; name?: string }) =>
  target.evaluate(
    (element, { how, text, name }) => {
      const data = new DataTransfer();
      if (text) data.setData('text/plain', text);
      if (name) data.items.add(new File(['hello'], name, { type: 'text/plain' }));
      const options = { bubbles: true, cancelable: true };
      element.dispatchEvent(
        how === 'paste'
          ? new ClipboardEvent('paste', { ...options, clipboardData: data })
          : new DragEvent('drop', { ...options, dataTransfer: data }),
      );
    },
    { how, text, name },
  );

test('files of any kind go into a draft, and are still there after a reload', async ({ page, isMobile }) => {
  await signIn(page);
  await page.goto('/new');
  const field = page.getByRole('textbox', { name: 'Describe a task' });
  const files = page.getByRole('list', { name: 'Attached files' }).getByRole('listitem');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files' }).click();
  await (
    await chooser
  ).setFiles([
    { name: 'pixel.png', mimeType: 'image/png', buffer: PIXEL },
    { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(3_000_000, 'pdf') },
  ]);
  await give(page.getByRole('heading', { name: 'What should I work on?' }), 'drop', { name: 'dropped.txt' });
  await give(field, 'paste', { text: 'a line of a log\n'.repeat(4000) });
  await give(field, 'paste', { text: 'short' });
  await expect(files).toHaveCount(4);
  await expect(field).toHaveValue('');

  const isThere = async () => {
    await expect(page.locator('li[aria-busy=true]')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(files.nth(0).getByRole('img', { name: 'pixel.png' })).toBeVisible();
    await expect(files.nth(1)).toContainText('report.pdf2.9 MB');
    await expect(files.nth(2)).toContainText('dropped.txt');
    await expect(files.nth(3)).toContainText('pasted-text.txt63 KB');
  };

  await isThere();
  // They lie in one line, which has scrolled to the newest.
  const tops = await files.evaluateAll((all) => all.map((file) => Math.round(file.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  await expect(files.nth(3)).toBeInViewport({ ratio: 1 });
  await page.reload();
  await isThere();
  const shown = files.nth(0).locator('img');
  await expect.poll(() => shown.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);

  await files.nth(1).getByRole('button', { name: 'Remove report.pdf' }).click();
  await expect(files).toHaveCount(3);
  await page.reload();
  await expect(files).toHaveCount(3);

  // What is dropped over a dialog isn't meant for the message. A toast is no such dialog.
  await page.evaluate(() => window.dispatchEvent(new ErrorEvent('error', { error: new Error('Something else') })));
  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('Something else');
  await give(field, 'drop', { name: 'under-a-toast.txt' });
  await expect(files).toHaveCount(4);
  if (isMobile) return;
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible();
  await give(page.getByRole('dialog', { name: 'Search' }), 'drop', { name: '.env' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Search' })).toHaveCount(0);
  await expect(files).toHaveCount(4);
});

test.describe('without a service worker', () => {
  // WebKit lets no test answer a request that goes through one.
  test.use({ serviceWorkers: 'block' });

  test('an upload that finds no server goes again by itself', async ({ page }) => {
    await signIn(page);
    await page.goto('/new');
    const ids: string[] = [];
    await page.route('**/v1/attachments/*?name=*', async (route) => {
      ids.push(new URL(route.request().url()).pathname);
      await (ids.length === 1 ? route.abort() : route.continue());
    });
    await give(page.getByRole('textbox', { name: 'Describe a task' }), 'drop', { name: 'notes.txt' });
    await expect.poll(() => ids.length).toBe(2);
    await expect(page.locator('li[aria-busy=false]').filter({ hasText: 'notes.txt' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(new Set(ids).size).toBe(1);
  });

  test('without a chat, the sidebar only offers a new one', async ({ page }) => {
    await page.routeWebSocket('**/v1/live', (socket) => {
      socket.onMessage((text) => {
        const { kind, id } = JSON.parse(String(text));
        const event = { kind: 'snapshot', sessions: [], nextCursor: null };
        socket.send(JSON.stringify(kind === 'follow' ? { kind: 'sessions', id, event } : { kind: 'pong' }));
      });
    });
    const asked = page.waitForResponse(/\/v1\/sessions\?settled=true/);
    await page.route(/\/v1\/sessions\?settled=true/, (route) =>
      route.fulfill({ json: { sessions: [], nextCursor: null } }),
    );
    await signIn(page);
    await asked;
    await expect(page.getByRole('navigation', { name: 'Chats' })).toHaveText('');
    await expect(page.getByRole('button', { name: /^Filter by repository/ })).toHaveCount(0);
  });

  test('who has no GitHub App yet is led through the setup', async ({ page }) => {
    await page.route('**/v1/github-app', (route) =>
      route.fulfill({ json: { installUrl: 'https://github.com/apps/x/installations/new', accounts: [] } }),
    );
    await page.goto(await answer(page));
    await expect(page).toHaveURL('/setup');
    await expect(page.getByRole('heading', { name: 'Connect GitHub' })).toBeVisible();
    await page.goto('/setup?step=models');
    await expect(page.getByRole('region', { name: 'Subscriptions' })).toContainText('ChatGPT');
    await expect(page.getByRole('region', { name: 'API keys' })).toContainText('Anthropic');
  });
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
