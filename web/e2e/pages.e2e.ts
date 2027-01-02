import { expect, type Page, type Route, test } from '@playwright/test';

import { codeIsThere, say, signIn } from './support.ts';

const GREETING = 'What should I work on?';
const greeting = (page: Page) => page.getByRole('heading', { name: GREETING });
const title = (page: Page, mark: string) => page.getByRole('heading', { name: `About ${mark}` });
const reply = (page: Page) => page.getByRole('textbox', { name: 'Reply' });
const openPage = (page: Page, mark: string) =>
  page.getByRole('listitem').filter({ hasText: mark }).getByRole('link').first();
const newMark = () => crypto.randomUUID().slice(0, 8);

// It would answer with code that it holds, and a test could not hold that back.
test.use({ serviceWorkers: 'block' });

/** Keeps back the code that is asked for from now on, until the returned function is called. */
async function holdCode(page: Page, only: (url: string) => boolean = () => true) {
  const held: Route[] = [];
  let isHeld = true;
  await page.route(/\/assets\/.*\.js$/, (route) => {
    if (!isHeld || !only(route.request().url())) return route.continue();
    held.push(route);

    return undefined;
  });

  return async () => {
    isHeld = false;
    await Promise.all(held.map((route) => route.continue()));
  };
}

test('the page before goes at once, also when the code of the next one takes long', async ({ page, isMobile }) => {
  await signIn(page);
  const mark = newMark();
  const path = `/chats/${await say(page, `${mark} be quick`)}`;
  const letGo = await holdCode(page, (url) => /\/home-/.test(url));
  await page.goto(path);
  await expect(title(page, mark)).toBeVisible();
  if (isMobile) await page.getByRole('link', { name: 'All chats' }).click();
  await page.getByRole('link', { name: 'New chat' }).first().click();
  await expect(page).toHaveURL('/new');
  await expect(title(page, mark)).toHaveCount(0, { timeout: 1000 });
  await letGo();
  await expect(greeting(page)).toBeVisible();
});

test('everything has its code before it is asked for', async ({ page, isMobile }) => {
  await signIn(page);
  const mark = newMark();
  await say(page, `${mark} be quick`);
  await page.goto('/new');
  await expect(greeting(page)).toBeVisible();
  await codeIsThere(page);
  await holdCode(page);

  await page.getByRole('combobox', { name: 'Model' }).click();
  await page.getByRole('link', { name: 'Subscriptions and API keys' }).click();
  await expect(page.getByRole('region', { name: 'Subscriptions' })).toBeVisible();
  await page.goBack();
  if (isMobile) await page.getByRole('link', { name: 'All chats' }).click();
  await openPage(page, mark).click();
  await expect(title(page, mark)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Transcript' }).getByText('All done.')).toBeVisible();
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(page.getByRole('button', { name: 'Delete chat' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page
    .getByRole('link', { name: isMobile ? 'All chats' : 'New chat' })
    .first()
    .click();
  if (!isMobile) await expect(greeting(page)).toBeVisible();
});

test('the page is always the one of the address, however fast they change', async ({ page, isMobile }) => {
  await signIn(page);
  const [one, two] = [newMark(), newMark()];
  const paths = [
    `/chats/${await say(page, `${one} report at once`)}`,
    `/chats/${await say(page, `${two} be quick`)}`,
  ] as const;
  await page.goto('/');
  const toList = async () => {
    if (isMobile) await page.getByRole('link', { name: 'All chats' }).click();
  };
  const toNew = () => page.getByRole('link', { name: 'New chat' }).first().click();

  const isAt = async (where: 'new' | 0 | 1) => {
    await expect(page).toHaveURL(where === 'new' ? '/new' : paths[where]);
    await expect(greeting(page)).toHaveCount(where === 'new' ? 1 : 0);
    await expect(title(page, one)).toHaveCount(where === 0 ? 1 : 0);
    await expect(title(page, two)).toHaveCount(where === 1 ? 1 : 0);
    await expect(reply(page)).toHaveCount(where === 'new' ? 0 : 1);
  };

  await openPage(page, one).click();
  await isAt(0);
  await toList();
  await openPage(page, two).click();
  await isAt(1);
  await toList();
  await toNew();
  await isAt('new');
  await page.goBack();
  if (isMobile) await page.goBack();
  await isAt(1);
  await page.goForward();
  if (isMobile) await page.goForward();
  await isAt('new');
  await toList();
  await openPage(page, one).click();
  await isAt(0);
  await page.reload();
  await isAt(0);
  await toList();
  await toNew();
  await isAt('new');

  // Each is left before it can have shown.
  await toList();
  await page.evaluate(([first, second]) => {
    const link = (path: string) => document.querySelector<HTMLElement>(`a[href="${path}"]`);
    const links = [link(first), link(second), link('/new'), link(second), link(first), link('/new'), link(second)];
    for (const one of links) one?.click();
  }, paths);
  await isAt(1);
});

test('the settings open over the page, and going back closes them', async ({ page, isMobile }) => {
  await signIn(page);
  const mark = newMark();
  const path = `/chats/${await say(page, `${mark} report at once`)}`;
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  const open = page.getByRole('link', { name: 'Settings' });

  await page.goto(isMobile ? '/' : path);
  const before = page.url();
  await open.click();
  await expect(dialog.getByRole('tabpanel', { name: 'GitHub' })).toContainText('payments-api');
  await dialog.getByRole('tab', { name: 'Models' }).click();
  await expect(page).toHaveURL(/settings=models/);
  await expect(dialog.getByRole('region', { name: 'API keys' })).toContainText('Anthropic');
  await page.reload();
  await expect(dialog.getByRole('region', { name: 'API keys' })).toBeVisible();
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(before);

  // From the model picker too, which goes as they come.
  await page.goto('/new');
  await page.getByRole('combobox', { name: 'Model' }).click();
  await page.getByRole('link', { name: 'Subscriptions and API keys' }).click();
  await expect(dialog.getByRole('region', { name: 'Subscriptions' })).toBeVisible();
  await expect(page.getByPlaceholder('Find a model')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL('/new');

  await page.goto('/?settings=account');
  await dialog.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
});
