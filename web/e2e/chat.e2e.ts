import { expect, type Locator, type Page, test } from '@playwright/test';

import { change, row, say, signIn } from './support.ts';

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
  await page.goto('/');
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

const LINES = 60;

/** A new file, as the server tells of it. */
function changed(path: string) {
  const lines = Array.from({ length: LINES }, (_, at) => `+line ${at}\n`).join('');
  const patch = `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${LINES} @@\n${lines}`;

  return {
    path,
    oldPath: null,
    status: 'added',
    added: LINES,
    removed: 0,
    binary: false,
    patch,
    patchTruncated: false,
  };
}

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
    await expect(page.locator('h2', { hasText: error.message })).toBeVisible();
    await expect(reply(page)).toHaveValue('One more');
    await expect(transcript(page).getByText('One more')).toHaveCount(0);
  });

  test('a commit is picked from a menu of its own, and a file from the tree', async ({ page, isMobile }) => {
    const press = (target: Locator) => (isMobile ? target.tap() : target.click());
    const subject = 'feat: a subject that is much too long for one line of any menu, however wide it may be';
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    const branch = [changed('docs/one.md'), changed('src/deep/two.ts'), changed('src/deep/three.ts')];
    await page.route(/\/changes\/refs/, (route) =>
      route.fulfill({
        json: {
          repo: '/work',
          head: { branch: 'work', sha },
          defaultBase: 'origin/main',
          refs: [],
          commits: [{ sha, subject, author: 'octo', committedAt: '2026-01-01T00:00:00.000Z' }],
        },
      }),
    );
    await page.route(/\/changes\?/, (route) => {
      const files = route.request().url().includes(sha) ? branch.slice(0, 1) : branch;
      const totals = { files: files.length, added: files.length * LINES, removed: 0 };

      return route.fulfill({
        json: { repo: '/work', scope: 'branch', base: null, head: sha, files, totals, truncated: false },
      });
    });
    await signIn(page);
    await page.goto(`/chats/${await say(page, 'Say hello')}?changes=beside`);

    const changes = page.getByRole('region', { name: 'Changes', exact: true });
    const last = changes.getByRole('region', { name: 'src/deep/two.ts' });
    await expect(changes.getByRole('region')).toHaveCount(3);
    await expect(last).not.toBeInViewport();
    if (isMobile) await press(changes.getByRole('button', { name: 'Files' }));
    const row = changes.getByRole('treeitem', { name: /two\.ts/ });
    await press(row);
    await expect(last).toBeInViewport();
    // Beside the changes it stays. Over them it has done its work.
    await expect(row).toBeVisible({ visible: !isMobile });

    await press(changes.getByRole('button', { name: 'Changes: Since main' }));
    await press(page.getByRole('menuitem', { name: /^Commits/ }));
    const commit = page.getByRole('menuitemradio', { name: subject });
    await expect(commit).toContainText('abcdef0');
    await press(commit);
    await expect(changes.getByRole('region')).toHaveCount(1);
    await expect(row).toHaveCount(0);
  });
});

test('a reload shows a chat at its end at once, and it stays there while the rest of it loads', async ({ page }) => {
  await signIn(page);
  const chat = await say(page, 'Number one: report at once');
  await page.goto(`/chats/${chat}`);
  const transcript = page.getByRole('region', { name: 'Transcript' });
  await expect(transcript.getByRole('heading', { name: 'What changed' })).toBeVisible();
  await reply(page).fill('Now show me');
  await send(page).click();
  const shown = transcript.locator('iframe');
  await expect(shown).toBeVisible();
  const height = async () => (await shown.boundingBox())?.height;
  await expect.poll(height).not.toBe(220);
  const settled = await height();

  await page.addInitScript(() => {
    const seen: number[] = [];
    Object.assign(window, { seen });

    const look = () => {
      const view = document.querySelector('[aria-label=Transcript]');
      // After the frame's own work, so it is what the person sees.
      if (view && getComputedStyle(view).visibility === 'visible')
        setTimeout(() => seen.push(Math.round(view.scrollHeight - view.clientHeight - view.scrollTop)));
      // oxlint-disable-next-line tests/no-frame-waits -- samples every rendered frame to catch a scroll flash on reload.
      requestAnimationFrame(look);
    };

    // oxlint-disable-next-line tests/no-frame-waits -- starts frame-by-frame scroll sampling during reload.
    requestAnimationFrame(look);
  });
  await page.reload();
  // What comes last: the page in its frame, which then says how high it is, and the colours of the code.
  await expect(shown.contentFrame().getByRole('heading', { name: 'Nine in ten' })).toBeVisible();
  await expect.poll(height).toBe(settled);
  await expect(transcript.locator('pre span[style]').first()).toBeVisible();
  const pictures = () => page.evaluate(() => (window as unknown as { seen: number[] }).seen);
  const before = (await pictures()).length;
  await expect.poll(async () => (await pictures()).length).toBeGreaterThan(before + 2);
  expect(await transcript.evaluate((view) => view.scrollHeight - view.clientHeight)).toBeGreaterThan(200);
  expect(Math.max(...(await pictures()))).toBeLessThanOrEqual(1);
});

test('a chat says where it works, and gets another environment from its menu', async ({ page }) => {
  await signIn(page);
  const name = `env-${crypto.randomUUID().slice(0, 8)}`;
  expect((await change(page, 'PUT', `/v1/environments/${name}`, {})).status).toBeLessThan(300);
  const chat = await say(page, 'Say hello', 'app');
  await page.goto(`/chats/${chat}`);
  await expect(page.getByTitle('Repository', { exact: true })).toHaveText('app');
  const environment = page.getByRole('menuitem', { name: /^Environment/ });
  const open = () => page.getByRole('button', { name: 'More', exact: true }).click();

  await open();
  await expect(environment).toContainText('None');
  await environment.click();
  await page.getByRole('menuitemradio', { name }).click();
  await expect(environment).toHaveCount(0);
  await open();
  await expect(environment).toContainText(name);
  await environment.click();
  await page.getByRole('menuitem', { name: `Edit ${name}` }).click();
  await expect(page.getByRole('dialog', { name: `Edit ${name}` })).toBeVisible();
});

test('the head says how the sandbox of a chat is, and what that means', async ({ page, isMobile }) => {
  await signIn(page);
  await page.goto(`/chats/${await say(page, 'Say hello')}`);
  // There is none in these tests.
  const state = page.getByRole('button', { name: 'Sandbox: Not answering' });
  if (isMobile) await state.tap();
  else await state.hover();
  await expect(page.getByRole('dialog', { name: 'Sandbox' })).toContainText('The next message tries it again.');
});

test('the ring beside the model says how full the context is, and what the chat used so far', async ({
  page,
  isMobile,
}) => {
  await openChat(page, `${crypto.randomUUID().slice(0, 8)} report at once`);
  const ring = page.getByRole('button', { name: /^Context: \d+%$/ });
  if (isMobile) await ring.tap();
  else await ring.hover();
  const card = page.getByRole('dialog', { name: 'Context and cost' });
  await expect(card).toContainText(/Context[\d.]+K? of \d+K/);
  await expect(card).toContainText('Compactions0');
  const lineOf = (name: string) => card.getByText(name, { exact: true }).locator('..');
  const before = await lineOf('Output').innerText();
  await expect(lineOf('Cache read')).toBeVisible();
  await expect(lineOf('Total cost')).toContainText('$');

  // It changes while it is open.
  const { activeConversationId } = JSON.parse(
    (await change(page, 'GET', `/v1/sessions/${page.url().split('/').at(-1)}`)).text,
  );
  await change(
    page,
    'POST',
    `/v1/sessions/${page.url().split('/').at(-1)}/conversations/${activeConversationId}/messages`,
    {
      operationId: crypto.randomUUID(),
      mode: 'followUp',
      text: 'Again: report at once',
    },
  );
  await expect(lineOf('Output')).not.toHaveText(before);
});
