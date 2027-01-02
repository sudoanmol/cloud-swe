// A page moves to a new build while nobody looks, unless somebody has begun something on it.
import { expect, type Page, test } from '@playwright/test';

import { row, say, signIn } from './support.ts';

// The test says when there is a new build.
test.use({ serviceWorkers: 'block' });

const mark = () => crypto.randomUUID().slice(0, 8);

/** Brings a new build and hides the page, and returns whether the page is another one after that. */
async function isReloadedByUpdate(page: Page) {
  const isMoving = await page.evaluate(async () => {
    let isMoving = false;
    window.navigation.addEventListener('navigate', () => (isMoving = true));
    Object.assign(window, { isSame: true });
    // The first one takes over a page that has its build already.
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    // oxlint-disable-next-line tests/no-real-time-wait -- Chromium reports reload synchronously, WebKit on the next macrotask.
    if (!isMoving) await new Promise((resolve) => setTimeout(resolve));

    return isMoving;
  });
  if (isMoving) await page.waitForFunction(() => !('isSame' in window));

  return isMoving;
}

test('a message that is being written is there after the move', async ({ page }) => {
  await signIn(page);
  await page.goto('/new');
  await page.getByRole('textbox', { name: 'Describe a task' }).fill('Half a');
  expect(await isReloadedByUpdate(page)).toBe(true);
  await expect(page.getByRole('textbox', { name: 'Describe a task' })).toHaveValue('Half a');
});

test('a form that is open stays', async ({ page, isMobile }) => {
  await signIn(page);
  await page.goto('/new');
  if (isMobile) await page.getByRole('button', { name: /^Where to work/ }).click();
  await page.getByRole('button', { name: /^Environment:/ }).click();
  await page.getByRole('menuitem', { name: 'New environment' }).click();
  const name = page.getByRole('dialog', { name: 'New environment' }).getByPlaceholder('payments');
  await name.fill('mine');
  expect(await isReloadedByUpdate(page)).toBe(false);
  await expect(name).toHaveValue('mine');
});

test('a sign-in that goes on in another tab stays', async ({ page }) => {
  await signIn(page);
  await page.goto('/setup?step=models');
  const start = page.getByRole('listitem').filter({ hasText: 'ChatGPT' }).getByRole('button', { name: 'Sign in' });
  await expect(start).toBeVisible();
  expect(await isReloadedByUpdate(page)).toBe(true);
  await start.click();
  const address = page.getByRole('textbox', { name: 'Address of the page it ended on' });
  await expect(address).toBeVisible();
  expect(await isReloadedByUpdate(page)).toBe(false);
  await expect(address).toBeVisible();
});

test('a short message and a file that the server lost hold nothing', async ({ page }) => {
  await signIn(page);
  await page.route('**/v1/attachments/*', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({ status: 404, json: { error: { code: 'attachment_not_found', message: 'It is gone.' } } });
    else await route.continue();
  });
  await page.goto('/new');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
  // It is on the server.
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.getByText('It isn’t on the server.')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new ErrorEvent('error', { error: new Error('Something small') })));
  await expect(page.getByText('Something small').first()).toBeVisible();
  expect(await isReloadedByUpdate(page)).toBe(true);
});

test('a picked answer stays, and a question that nobody began doesn’t hold the page', async ({ page }) => {
  await signIn(page);
  await page.goto(`/chats/${await say(page, `${mark()} ask me`)}`);
  const answer = page.getByRole('group', { name: 'Which database should it use?' }).getByText('SQLite');
  await expect(answer).toBeVisible();
  expect(await isReloadedByUpdate(page)).toBe(true);
  await answer.click();
  expect(await isReloadedByUpdate(page)).toBe(false);
});

test('a file on its way stays, also on another page', async ({ page, isMobile }) => {
  await signIn(page);
  const name = mark();
  await say(page, `${name} be quick`);
  await page.route('**/v1/attachments/**', () => undefined);
  await page.goto('/new');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
  await expect(page.getByText('notes.txt')).toBeVisible();
  if (isMobile) await page.getByRole('link', { name: 'All chats' }).click();
  await row(page, name).getByRole('link').click();
  await expect(page).toHaveURL(/\/chats\//);
  expect(await isReloadedByUpdate(page)).toBe(false);
});
