import { readFileSync } from 'node:fs';

import { expect, type Page, test } from '@playwright/test';

/** The server's address, as the browser sends it along with a change. */
const origin = () => test.info().project.use.baseURL ?? '';

/** Starts a sign-in, and returns the address that GitHub sends the browser back to. */
export async function answer(page: Page) {
  const login = await page.request.get('/v1/auth/login', { maxRedirects: 0 });
  const state = new URL(login.headers().location ?? '').searchParams.get('state') ?? '';

  return `/v1/auth/callback/github?${new URLSearchParams({ code: 'yes', state }).toString()}`;
}

/**
 * Makes the browser one that was here before: signed in, set up, and with what else it remembers in `kept`. It opens no
 * page. The login itself has tests of its own: its sky takes seconds to draw without a graphics chip.
 */
export async function signIn(page: Page, kept: Readonly<Record<string, object | string | boolean>> = {}) {
  const signedIn = await page.request.get(await answer(page), { maxRedirects: 0 });
  expect(signedIn.headers().location).toContain('sign-in=done');
  const context = page.context();
  const { cookies } = await context.storageState();
  const remembered = Object.entries({ 'set-up': true, ...kept });
  const localStorage = [
    { name: 'signed-in', value: 'yes' },
    ...remembered.map(([name, value]) => ({ name, value: JSON.stringify(value) })),
  ];
  await context.setStorageState({ cookies, origins: [{ origin: origin(), localStorage }] });
}

/** Asks the server for something, as another device would. */
export async function change(page: Page, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: object) {
  const response = await page.request.fetch(path, { method, headers: { Origin: origin() }, data: body });

  return { status: response.status(), text: await response.text() };
}

type Chunk = { file: string; isDynamicEntry?: boolean; imports?: string[] };

/** Every file of code that the app loads ahead: its pages and parts, and what those bring. Only the login needs its sky. */
function codeAhead() {
  const text = readFileSync(new URL('../dist/.vite/manifest.json', import.meta.url), 'utf8');
  const manifest = JSON.parse(text) as Record<string, Chunk>;
  const keys = new Set(
    Object.keys(manifest).filter(
      (key) => key.startsWith('src/') && key !== 'src/login/sky.ts' && manifest[key]?.isDynamicEntry,
    ),
  );
  // A set also goes through what is added on the way.
  for (const key of keys) for (const one of manifest[key]?.imports ?? []) keys.add(one);

  return [...keys].map((key) => `/${manifest[key]?.file}`);
}

/** Waits until the page has loaded all its code. */
export async function codeIsThere(page: Page) {
  const wanted = codeAhead();
  const missing = () =>
    page.evaluate((files) => {
      const loaded = new Set(performance.getEntriesByType('resource').map(({ name }) => new URL(name).pathname));

      return files.filter((file) => !loaded.has(file));
    }, wanted);
  await expect.poll(missing).toEqual([]);
}

/**
 * Lets the page's clock run ahead until `isThere`, for what comes only after several of the page's waits. The page has
 * to have `page.clock.install()` from before it was opened.
 */
export async function hurry(page: Page, isThere: () => boolean | Promise<boolean>) {
  const look = async () => {
    const isOver = await isThere();
    // Less than the page gives the server for an answer.
    if (!isOver) await page.clock.fastForward(4_000);

    return isOver;
  };
  await expect.poll(look, { intervals: [100] }).toBe(true);
}

/** Makes a chat and says something to it. */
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
