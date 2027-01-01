import { expect, type Page } from '@playwright/test';

/** Starts a sign-in, and returns the address that GitHub sends the browser back to. */
export async function answer(page: Page) {
  const login = await page.request.get('/v1/auth/login', { maxRedirects: 0 });
  const state = new URL(login.headers().location ?? '').searchParams.get('state') ?? '';

  return `/v1/auth/callback/github?${new URLSearchParams({ code: 'yes', state }).toString()}`;
}

/** Signs in as a person does, but for GitHub's own page: the test brings back the answer that it would. */
export async function signIn(page: Page) {
  await page.goto(await answer(page));
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('link', { name: 'New chat' }).first()).toBeVisible();
  await expect(page.locator('canvas')).toHaveCount(0);
}

export const change = (page: Page, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: object) =>
  page.evaluate(
    async ({ path, init }) => {
      const response = await fetch(path, init);

      return { status: response.status, text: await response.text() };
    },
    { path, init: { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) } },
  );

/** Makes a chat and says something to it, as another device would. */
export async function say(page: Page, text: string, repo?: string) {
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

export const shelf = (page: Page, name: string) => page.getByRole('region', { name });
export const row = (page: Page, text: string) => page.getByRole('listitem').filter({ hasText: text });
