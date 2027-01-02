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

/** Says more to a chat, each after the one before. */
async function addTurns(page: Page, chat: string, turns: number) {
  const { activeConversationId } = JSON.parse((await change(page, 'GET', `/v1/sessions/${chat}`)).text);
  for (let turn = 1; turn <= turns; turn++)
    await change(page, 'POST', `/v1/sessions/${chat}/conversations/${activeConversationId}/messages`, {
      operationId: crypto.randomUUID(),
      mode: 'followUp',
      text: `turn ${turn} be quick`,
    });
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

test('a message that much came after while the page heard nothing doesn’t stay at the end', async ({ page }) => {
  await signIn(page);
  const sockets: { close: () => Promise<void> }[] = [];
  let isUp = true;
  await page.routeWebSocket('**/v1/live', (socket) => {
    if (!isUp) return void socket.close();
    socket.connectToServer();
    sockets.push(socket);
  });
  const chat = await say(page, `${mark()} be quick`);
  await page.goto(`/chats/${chat}`);
  await expect(transcript(page).getByText('All done.')).toBeVisible();
  isUp = false;
  await Promise.all(sockets.map((socket) => socket.close()));
  await reply(page).fill('Deploy it once');
  await send(page).click();
  await expect.poll(() => messagesIn(page, chat)).toContain('Deploy it once');
  await addTurns(page, chat, 60);
  isUp = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(transcript(page).getByText('turn 60 be quick')).toBeVisible();
  // It is further up than what the page holds.
  await expect(transcript(page).getByText('Deploy it once')).toHaveCount(0);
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
    // Longer than a few attempts take.
    await page.waitForTimeout(4_000);
    await expect(page.getByText('There is no page here.')).toHaveCount(0);
    isUp = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(transcript(page).getByText('All done.')).toBeVisible();
  });

test('a chat that the server stumbles over once is there a moment later', async ({ page }) => {
  await signIn(page);
  const chat = await say(page, `${mark()} be quick`);
  await expect.poll(async () => (await change(page, 'POST', `/v1/sessions/${chat}/settle`)).status).toBeLessThan(300);
  let asked = 0;
  await page.route(`**/v1/sessions/${chat}`, async (route) => {
    asked++;
    if (asked > 1) await route.continue();
    else await route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'Oh no.' } } });
  });
  await page.goto(`/chats/${chat}`);
  await expect(transcript(page).getByText('All done.')).toBeVisible();
});

test('what is asked without a network is noted down as it is then', async ({ page, context }) => {
  await signIn(page);
  await page.goto(`/chats/${await say(page, `${mark()} take long`)}`);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  await reply(page).fill('And then this');
  await reply(page).press('ControlOrMeta+Enter');
  const back = page.getByRole('button', { name: 'Take it back' });
  await expect(back).toBeEnabled();
  await context.setOffline(true);
  await back.click();
  // The page is closed before the network is there again.
  await page.close();
  await context.setOffline(false);
  const next = await context.newPage();
  await next.goto('/');
  await expect.poll(() => next.evaluate(() => Object.values(localStorage).includes('And then this'))).toBe(true);
});

test('words written after a start without a network are not sent with it', async ({ page, context }) => {
  await signIn(page);
  await page.goto('/new');
  const task = `${mark()} be quick`;
  const field = page.getByRole('textbox', { name: 'Describe a task' });
  await field.fill(task);
  await expect(send(page)).toBeEnabled();
  await context.setOffline(true);
  await send(page).click();
  await field.pressSequentially(' and a half-writ');
  await context.setOffline(false);
  await expect(page).toHaveURL(/\/chats\//);
  await expect(transcript(page).getByText('All done.')).toBeVisible();
  await expect(transcript(page).getByText(task, { exact: true })).toBeVisible();
  await expect(reply(page)).toHaveValue('and a half-writ');
});

test('what is written after a stop that got lost is sent once the stop is through', async ({ page }) => {
  await signIn(page);
  const first = `${mark()} take long`;
  const chat = await say(page, first);
  await page.goto(`/chats/${chat}`);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  let isUp = false;
  await page.route(/\/(messages|cancel)$/, (route) => (isUp ? route.continue() : route.abort()));
  await page.getByRole('button', { name: 'Stop' }).click();
  await reply(page).fill('Do this instead');
  await send(page).click();
  await expect(transcript(page).getByText('Waiting for the server')).toBeVisible();
  isUp = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => messagesIn(page, chat)).toEqual([first, 'Do this instead']);
  await expect(transcript(page).getByText('Do this instead')).toHaveCount(1);
  await expect(reply(page)).toHaveValue('');
});

test('a stop that the server can’t confirm at first brings back what waited, without another press', async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`/chats/${await say(page, `${mark()} take long`)}`);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  await reply(page).fill('And then this');
  await reply(page).press('ControlOrMeta+Enter');
  await expect(page.getByRole('button', { name: 'Take it back' })).toBeEnabled();
  let asked = 0;
  await page.route('**/cancel', async (route) => {
    asked++;
    const response = await route.fetch();
    if (asked > 1) await route.fulfill({ response });
    else await route.fulfill({ status: 503, json: { error: { code: 'cancel_unconfirmed', message: 'Not yet.' } } });
  });
  const stop = page.getByRole('button', { name: 'Stop' });
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(reply(page)).toHaveValue('And then this');
});

test('another press on Stop asks at once, and a message that got no answer goes on saying so', async ({ page }) => {
  await signIn(page);
  await page.goto(`/chats/${await say(page, `${mark()} take long`)}`);
  await expect(transcript(page).getByText(/^This answer comes a word/)).toBeVisible();
  await page.route('**/messages', (route) => route.abort());
  await reply(page).fill('Do this too');
  await send(page).click();
  const waiting = transcript(page).getByText('Waiting for the server');
  await expect(waiting).toBeVisible();

  let asked = 0;
  let isUp = false;
  await page.route('**/cancel', async (route) => {
    asked++;
    await (isUp ? route.continue() : route.abort());
  });
  const stop = page.getByRole('button', { name: 'Stop' });
  await stop.click();
  // The fifth would come after more than six seconds.
  await expect.poll(() => asked, { timeout: 12_000 }).toBe(4);
  isUp = true;
  await stop.click();
  await expect.poll(() => asked, { timeout: 2_000 }).toBe(5);
  await expect(stop).toHaveCount(0);
  await expect(waiting).toBeVisible();
});

test('a chat that the server doesn’t have says so', async ({ page }) => {
  await signIn(page);
  await page.goto(`/chats/${crypto.randomUUID()}`);
  await expect(page.getByText('There is no page here.')).toBeVisible();
});

test('a server that fails everything the page asks for is said once', async ({ page }) => {
  await signIn(page);
  let failed = 0;
  await page.route('**/v1/**', async (route) => {
    failed++;
    await route.fulfill({ status: 502 });
  });
  await page.reload();
  const same = page.getByRole('region', { name: 'Notifications' }).getByText('The server didn’t answer as it should');
  await expect(same.first()).toBeVisible();
  // Until all that the page asked for has failed for good.
  await expect.poll(() => failed).toBeGreaterThan(5);
  await page.waitForTimeout(1_000);
  await expect(same).toHaveCount(1);
});

test('older messages that can’t be loaded are asked for once, and again with a press', async ({ page }) => {
  await signIn(page);
  const chat = await say(page, 'turn 0 be quick');
  await addTurns(page, chat, 59);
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
