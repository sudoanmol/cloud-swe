import { expect, type Page, test } from '@playwright/test';

import { row, say, signIn } from './support.ts';

const transcript = (page: Page) => page.getByRole('region', { name: 'Transcript' });
const reply = (page: Page) => page.getByRole('textbox', { name: 'Reply' });
const send = (page: Page) => page.getByRole('button', { name: 'Send', exact: true });

/** Opens a chat in which this was said. */
async function openChat(page: Page, text: string) {
  await signIn(page);
  await page.goto(`/chats/${await say(page, text)}`);
  await expect(transcript(page).getByText(text)).toBeVisible();
}

test('a task becomes a chat, which can be followed, added to and stopped', async ({ page }) => {
  await signIn(page);
  await page.goto('/new');
  const mark = crypto.randomUUID().slice(0, 8);
  await page.getByRole('textbox', { name: 'Describe a task' }).fill(`${mark} take long`);
  await send(page).click();
  await expect(page).toHaveURL(/\/chats\//);
  await expect(transcript(page).getByText(`${mark} take long`)).toHaveCount(1);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  await expect(transcript(page).getByText('Working')).toBeVisible();

  await reply(page).fill('And then this');
  await reply(page).press('ControlOrMeta+Enter');
  await expect(reply(page)).toHaveValue('');
  const queued = page.getByRole('list', { name: 'Waiting to be sent' });
  await expect(queued).toContainText('And then this');
  await queued.getByRole('button', { name: 'Take it back' }).click();
  await expect(queued).toHaveCount(0);
  await expect(reply(page)).toHaveValue('And then this');

  await reply(page).fill('');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(transcript(page).getByText(/^Stopped after/)).toBeVisible();
  await reply(page).fill('All done?');
  await send(page).click();
  await expect(transcript(page).getByText('All done.')).toBeVisible();
  await expect(transcript(page).getByText('All done?')).toHaveCount(1);
  await page.reload();
  await expect(transcript(page).getByText('All done.')).toBeVisible();
});

test('a message sent into the work shows in the chat, and that it waits to be read', async ({ page, isMobile }) => {
  await openChat(page, `${crypto.randomUUID().slice(0, 8)} take a while`);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  await reply(page).fill('All done?');
  if (isMobile) await send(page).click();
  else await reply(page).press('Enter');
  const waiting = transcript(page).getByText('Waiting to be read');
  await expect(waiting).toBeVisible();
  await expect(transcript(page).getByText('All done?')).toBeInViewport();
  await expect(page.getByRole('list', { name: 'Waiting to be sent' })).toHaveCount(0);
  await expect(transcript(page).getByText('All done.')).toBeVisible({ timeout: 10_000 });
  await expect(waiting).toHaveCount(0);
  // Reading it moves nothing out of sight.
  await expect(transcript(page).getByText('All done.')).toBeInViewport();
  await expect(transcript(page).getByText('All done?')).toHaveCount(1);
});

test('a question is answered in place of a message', async ({ page, isMobile }) => {
  const mark = crypto.randomUUID().slice(0, 8);
  await openChat(page, `${mark} ask me`);
  const question = page.getByRole('group', { name: 'Which database should it use?' });
  await expect(question).toBeVisible();
  await expect(reply(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Next question' })).toBeHidden();
  // The numbers are for who has a keyboard.
  if (isMobile) await question.getByText('SQLite').click();
  else await page.keyboard.press('1');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(transcript(page).getByText('You chose: SQLite')).toBeVisible();
  await expect(transcript(page).getByText('All done.')).toBeVisible();
  await expect(reply(page)).toBeVisible();
});

test('a page that the agent shows is as high as what is on it, and opens in full', async ({ page }) => {
  await openChat(page, `${crypto.randomUUID().slice(0, 8)} show me`);
  await expect(transcript(page).getByText('There it is.')).toBeVisible();
  const frame = transcript(page).getByTitle('Deliveries by attempt');
  await expect(frame.contentFrame().getByRole('heading', { name: 'Nine in ten' })).toBeVisible();
  await expect.poll(async () => (await frame.boundingBox())?.height).toBeGreaterThan(300);
  await page.getByRole('button', { name: 'Full screen' }).click();
  const full = page.getByRole('dialog', { name: 'Deliveries by attempt' });
  const heading = full.getByTitle('Deliveries by attempt').contentFrame().getByRole('heading', { name: 'Nine in ten' });
  await expect(heading).toBeVisible();
  await full.getByRole('button', { name: 'Close' }).click();
  await expect(full).toHaveCount(0);
});

test('a chat opens from the list, and the list shows which one is open', async ({ page, isMobile }) => {
  await signIn(page);
  const mark = crypto.randomUUID().slice(0, 8);
  await say(page, `${mark} be quick`);
  const link = row(page, `${mark} be quick`).getByRole('link');
  await link.click();
  await expect(transcript(page).getByText('All done.')).toBeVisible();
  await expect(page.getByRole('heading', { name: `About ${mark} be quick` })).toBeVisible();
  if (isMobile) await page.getByRole('link', { name: 'All chats' }).click();
  else await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(link).toBeVisible();
});

test('the changes take the place of the chat and give it back', async ({ page, isMobile }) => {
  test.skip(isMobile, 'A phone has room for one of them.');
  await signIn(page);
  await page.goto(`/chats/${await say(page, `${crypto.randomUUID().slice(0, 8)} be quick`)}?changes=beside`);
  await expect(transcript(page)).toBeVisible();
  await page.getByRole('button', { name: 'Maximize' }).click();
  await expect(transcript(page)).toBeHidden();
  await expect(page.getByRole('link', { name: 'New chat' }).first()).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Minimize' }).click();
  await expect(transcript(page)).toBeVisible();
  await page.getByRole('button', { name: 'Close the changes' }).click();
  await expect(page.getByRole('region', { name: 'Changes' })).toHaveCount(0);
});

test.describe('without a service worker', () => {
  // WebKit lets no test answer a request that goes through one.
  test.use({ serviceWorkers: 'block' });

  test('a message that the server refuses comes back into the field', async ({ page }) => {
    await openChat(page, `${crypto.randomUUID().slice(0, 8)} be quick`);
    await expect(transcript(page).getByText('All done.')).toBeVisible();
    const error = { code: 'input_queue_full', message: 'Too many messages wait already.' };
    await page.route('**/messages', (route) => route.fulfill({ status: 409, json: { error } }));
    await reply(page).fill('One more');
    await send(page).click();
    await expect(page.locator('p', { hasText: error.message })).toBeVisible();
    await expect(reply(page)).toHaveValue('One more');
    await expect(transcript(page).getByText('One more')).toHaveCount(0);
  });
});
