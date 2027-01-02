// What was chosen for the next chat is what it starts with, whatever the lists say at that moment.
import { expect, type Page, test } from '@playwright/test';

import { change, say, signIn } from './support.ts';

// WebKit lets no test answer a request that goes through one.
test.use({ serviceWorkers: 'block' });

const field = (page: Page) => page.getByRole('textbox', { name: 'Describe a task' });
const send = (page: Page) => page.getByRole('button', { name: 'Send', exact: true });
const model = (page: Page) => page.getByRole('combobox', { name: 'Model' });
const mark = () => crypto.randomUUID().slice(0, 8);
const HAIKU = { provider: 'anthropic', id: 'claude-haiku-5-5' };

/** Says something to a new chat, and returns what the chat was asked for with. */
async function start(page: Page) {
  const asked = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/v1/sessions'));
  await field(page).fill(`${mark()} be quick`);
  await send(page).click();
  const body: unknown = (await asked).postDataJSON();
  await expect(page).toHaveURL(/\/chats\//);

  return body;
}

test('a model whose key is gone stays picked, and asks for a key instead of another payer', async ({ page }) => {
  await signIn(page, { model: { provider: 'openai', id: 'gpt-6.2-sol' } });
  await page.goto('/new');
  await expect(page.getByText('There is no key for OpenAI.')).toBeVisible();
  await expect(model(page)).toContainText('gpt-6.2-sol');
  await field(page).fill('Do it');
  await expect(send(page)).toBeDisabled();
  await page.getByRole('link', { name: 'Add a key' }).click();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  await expect(page).toHaveURL(/settings=models/);
});

test('a model that a newer one replaced in the list still runs', async ({ page }) => {
  await signIn(page, { model: HAIKU, effort: 'low' });
  await page.route('**/v1/models', async (route) => {
    const response = await route.fetch();
    const { providers } = (await response.json()) as { providers: { models: { id: string }[] }[] };
    for (const provider of providers) provider.models = provider.models.filter(({ id }) => !id.includes('haiku'));
    await route.fulfill({ response, json: { providers } });
  });
  const chat = await say(page, `${mark()} be quick`);
  await change(page, 'PATCH', `/v1/sessions/${chat}`, { model: { ...HAIKU, effort: 'low' } });
  await page.goto(`/chats/${chat}`);
  await expect(model(page)).toContainText(HAIKU.id);

  await page.goto('/new');
  await expect(model(page)).toContainText(HAIKU.id);
  expect(await start(page)).toMatchObject({ model: { ...HAIKU, effort: 'low' } });
});

for (const how of ['slow', 'broken'] as const)
  test(`a chat started while the lists are ${how} gets the environment and the model that were chosen`, async ({
    page,
  }) => {
    const environment = `env-${mark()}`;
    await signIn(page, { environment, model: HAIKU, effort: 'low' });
    await change(page, 'PUT', `/v1/environments/${environment}`, {});
    await page.route(/\/v1\/(environments|models)$/, async (route) => {
      if (how === 'broken') await route.fulfill({ status: 500, json: {} });
    });
    await page.goto('/new');
    expect(await start(page)).toMatchObject({ environment, model: { ...HAIKU, effort: 'low' } });
  });

test('a picked model keeps an effort that it takes, also for when the lists are gone', async ({ page }) => {
  await signIn(page, { effort: 'max' });
  let isThere = true;
  await page.route('**/v1/models', async (route) => {
    if (!isThere) return route.fulfill({ status: 500, json: {} });
    const response = await route.fetch();
    const { providers } = (await response.json()) as { providers: { models: { id: string; efforts: string[] }[] }[] };
    for (const { id, efforts } of providers.flatMap(({ models }) => models))
      if (id.includes('haiku')) efforts.splice(0, efforts.length, 'low', 'high');
    await route.fulfill({ response, json: { providers } });
  });
  await page.goto('/new');
  await model(page).click();
  await page.getByRole('option', { name: 'Claude Haiku 5.5' }).click();
  await expect(page.getByRole('option')).toHaveCount(0);
  await expect(model(page)).toContainText('Claude Haiku 5.5');
  isThere = false;
  await page.reload();
  expect(await start(page)).toMatchObject({ model: { ...HAIKU, effort: 'high' } });
});

test('an environment that was deleted is none', async ({ page }) => {
  await signIn(page, { environment: 'long-gone' });
  const listed = page.waitForResponse('**/v1/environments');
  await page.goto('/new');
  await listed;
  await expect(page.getByText('long-gone')).toHaveCount(0);
  expect(await start(page)).not.toHaveProperty('environment');
});
