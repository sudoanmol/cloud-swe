// What the app does while the server can't be reached, or when its answer never comes back.
import { expect, type Page, test } from '@playwright/test';

import { change, say, signIn } from './support.ts';

// WebKit lets no test answer a request that goes through one.
test.use({ serviceWorkers: 'block' });

const transcript = (page: Page) => page.getByRole('region', { name: 'Transcript' });
const reply = (page: Page) => page.getByRole('textbox', { name: 'Reply' });
const send = (page: Page) => page.getByRole('button', { name: 'Send', exact: true });
const mark = () => crypto.randomUUID().slice(0, 8);

/** The messages that the server has of a chat, oldest first. */
async function messagesIn(page: Page, chat: string) {
  const { activeConversationId } = JSON.parse((await change(page, 'GET', `/v1/sessions/${chat}`)).text);
  const { text } = await change(page, 'GET', `/v1/sessions/${chat}/conversations/${activeConversationId}/history`);

  return (JSON.parse(text).entries as { role?: string; content: { text: string }[] }[])
    .filter(({ role }) => role === 'user')
    .map(({ content }) => content[0]?.text);
}

test('a message waits for a server that is gone, says so, and goes once it is back', async ({ page }) => {
  await signIn(page);
  const first = `${mark()} be quick`;
  const chat = await say(page, first);
  await page.goto(`/chats/${chat}`);
  await expect(transcript(page).getByText('All done.')).toBeVisible();

  let isLost = true;
  await page.route('**/messages', async (route) => {
    if (!isLost) return route.continue();
    await route.abort();
  });
  await reply(page).fill('Deploy it once');
  await send(page).click();
  await expect(reply(page)).toHaveValue('');
  await expect(transcript(page).getByText('Waiting for the server')).toBeVisible();
  await expect(reply(page)).toHaveValue('');

  // Closed and opened again before anything came through.
  await page.reload();
  await expect(transcript(page).getByText('Waiting for the server')).toBeVisible();
  await expect(transcript(page).getByText('Deploy it once')).toHaveCount(1);
  await expect(reply(page)).toHaveValue('');
  isLost = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(transcript(page).getByText('Waiting for the server')).toHaveCount(0);
  await expect.poll(() => messagesIn(page, chat)).toEqual([first, 'Deploy it once']);
  await expect(transcript(page).getByText('Deploy it once')).toHaveCount(1);
});

test('a message that the server took without a word is in the chat once', async ({ page }) => {
  await signIn(page);
  const first = `${mark()} be quick`;
  const chat = await say(page, first);
  await page.goto(`/chats/${chat}`);
  await expect(transcript(page).getByText('All done.')).toBeVisible();

  const ids: string[] = [];
  await page.route('**/messages', async (route) => {
    ids.push(route.request().postDataJSON().operationId);
    const answer = await route.fetch();
    if (ids.length < 4) await route.abort();
    else await route.fulfill({ response: answer });
  });
  await reply(page).fill('Deploy it once');
  await send(page).click();
  await expect.poll(() => ids.length, { timeout: 12_000 }).toBe(4);
  expect(new Set(ids).size).toBe(1);
  await expect(reply(page)).toHaveValue('');
  await expect(transcript(page).getByText('Deploy it once')).toHaveCount(1);
  expect(await messagesIn(page, chat)).toEqual([first, 'Deploy it once']);
});

test('words taken back from a server that doesn’t answer come back with its answer', async ({ page }) => {
  await signIn(page);
  await page.goto(`/chats/${await say(page, `${mark()} take long`)}`);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  await reply(page).fill('And then this');
  await reply(page).press('ControlOrMeta+Enter');
  const queued = page.getByRole('list', { name: 'Waiting to be sent' });
  await expect(queued).toContainText('And then this');

  // It is withdrawn, and the page is closed before it hears of that.
  let isLost = true;
  await page.route('**/cancel', async (route) => {
    const answer = await route.fetch();
    if (isLost) await route.abort();
    else await route.fulfill({ response: answer });
  });
  await queued.getByRole('button', { name: 'Take it back' }).click();
  await expect(queued).toHaveCount(0);
  await expect(reply(page)).toHaveValue('');
  isLost = false;
  await page.reload();
  await expect(reply(page)).toHaveValue('And then this');
});

for (const kind of ['listed', 'settled'] as const)
  test(`a ${kind} chat opened while the server is gone is there once it is back`, async ({ page }) => {
    await signIn(page);
    const chat = await say(page, `${mark()} be quick`);
    if (kind === 'settled')
      await expect
        .poll(async () => (await change(page, 'POST', `/v1/sessions/${chat}/settle`)).status)
        .toBeLessThan(300);

    let isUp = false;
    await page.routeWebSocket('**/v1/live', (socket) => void (isUp ? socket.connectToServer() : socket.close()));
    await page.route(`**/v1/sessions/${chat}`, (route) => (isUp ? route.continue() : route.abort()));
    await page.goto(`/chats/${chat}`);
    await expect(page.getByText('Can’t reach your server')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('There is no page here.')).toHaveCount(0);
    isUp = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(transcript(page).getByText('All done.')).toBeVisible();
  });

test('a chat that the server doesn’t have says so', async ({ page }) => {
  await signIn(page);
  await page.goto(`/chats/${crypto.randomUUID()}`);
  await expect(page.getByText('There is no page here.')).toBeVisible();
});

test('older messages that can’t be loaded are asked for once, and again with a press', async ({ page }) => {
  await signIn(page);
  const chat = await say(page, 'turn 0 be quick');
  const { activeConversationId } = JSON.parse((await change(page, 'GET', `/v1/sessions/${chat}`)).text);
  const conversation = `/v1/sessions/${chat}/conversations/${activeConversationId}`;
  for (let turn = 1; turn < 60; turn++)
    await change(page, 'POST', `${conversation}/messages`, {
      operationId: crypto.randomUUID(),
      mode: 'followUp',
      text: `turn ${turn} be quick`,
    });
  let asked = 0;
  await page.route(/\/history\?/, async (route) => {
    asked++;
    if (asked > 1) await route.continue();
    else await route.abort();
  });
  await page.goto(`/chats/${chat}`);
  await expect(transcript(page).getByText('turn 59 be quick')).toBeVisible();
  const view = transcript(page);
  await view.evaluate((element) => element.dispatchEvent(new WheelEvent('wheel', { bubbles: true })));
  await view.evaluate((element) => (element.scrollTop = 0));
  const more = page.getByRole('button', { name: 'Show earlier messages' });
  await expect(page.getByText(/can’t be reached. Nothing was lost/).first()).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(asked).toBe(1);
  await more.click();
  await expect(transcript(page).getByText('turn 0 be quick')).toBeAttached();
});
