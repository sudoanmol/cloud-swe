import { expect, type Page, test } from '@playwright/test';

import { change, codeIsThere, say, signIn } from './support.ts';

/** What three of four visits have to stay under. A slow phone on a slow network stands in for them here. */
const LIMITS = { largestPaintMs: 2_500, layoutShift: 0.1, navigationMs: 200 };
/** How often somebody wrote in the long chat. */
const TURNS = 25;

test('a first visit on a slow phone shows the page in time, and nothing in it jumps', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can be slowed down and measures these');
  const tools = await page.context().newCDPSession(page);
  await tools.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await tools.send('Network.enable');
  // Lighthouse's slow 4G.
  await tools.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  });
  await page.goto('/');
  await expect(page.getByRole('heading')).toBeVisible();

  const measured = await page.evaluate(async () => {
    const read = (type: string) =>
      new Promise<PerformanceEntry[]>((resolve) => {
        new PerformanceObserver((list) => resolve(list.getEntries())).observe({ type, buffered: true });
        // oxlint-disable-next-line tests/no-real-time-wait -- fallback timeout when browser emits no buffered entry.
        setTimeout(() => resolve([]), 1_000);
      });

    const shifts = (await read('layout-shift')) as (PerformanceEntry & { value: number })[];

    return {
      largestPaintMs: (await read('largest-contentful-paint')).at(-1)?.startTime ?? Infinity,
      layoutShift: shifts.reduce((sum, { value }) => sum + value, 0),
    };
  });

  test.info().annotations.push({ type: 'measured', description: JSON.stringify(measured) });
  expect(measured.largestPaintMs).toBeLessThan(LIMITS.largestPaintMs);
  expect(measured.layoutShift).toBeLessThan(LIMITS.layoutShift);
});

test('a page whose code is loaded shows at once', async ({ page }) => {
  // Register before goto so `loadAhead` on Safari (30 ms after `load`) cannot win the race against `link.focus()`.
  const code = page.waitForResponse(/\/assets\/_in-.*\.js$/);
  await page.goto('/nowhere');
  const link = page.getByRole('link', { name: 'Go to the start' });
  // Pointing at it loads the page's code if `loadAhead` has not already done so.
  await link.focus();
  await code;

  const took = await link.evaluate(
    (element: HTMLElement) =>
      new Promise<number>((resolve) => {
        const since = performance.now();
        new MutationObserver((_changes, observer) => {
          if (!document.querySelector('h1')) return;
          observer.disconnect();
          requestAnimationFrame(() => resolve(performance.now() - since));
        }).observe(document.body, { childList: true, subtree: true });
        element.click();
      }),
  );

  test.info().annotations.push({ type: 'measured', description: `${took.toFixed(0)} ms` });
  expect(took).toBeLessThan(LIMITS.navigationMs);
});

test('a press shows the next page at once, from chat to chat too', async ({ page, browserName }) => {
  await signIn(page);
  const marks = [crypto.randomUUID().slice(0, 8), crypto.randomUUID().slice(0, 8)] as const;
  const chats = [
    `/chats/${await say(page, `${marks[0]} report at once`)}`,
    `/chats/${await say(page, `${marks[1]} report at once`)}`,
  ] as const;
  // The list stays beside the page on every screen here, so that each press goes straight to the next page.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/new');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await codeIsThere(page);

  if (browserName === 'chromium') {
    const tools = await page.context().newCDPSession(page);
    await tools.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }

  /** From the press until the first picture with the next page's heading. */
  const press = (href: string, heading: string) =>
    page.evaluate(
      ({ href, heading }) =>
        new Promise<number>((resolve) => {
          const since = performance.now();
          const look = () => {
            const isThere = [...document.querySelectorAll('h1')].some((one) => one.textContent.includes(heading));
            if (isThere) resolve(Math.round(performance.now() - since));
            else requestAnimationFrame(look);
          };
          document.querySelector<HTMLElement>(`a[href="${href}"]`)?.click();
          requestAnimationFrame(look);
        }),
      { href, heading },
    );

  const took: Record<string, number> = {};
  took['to a chat'] = await press(chats[0], marks[0]);
  took['to another chat'] = await press(chats[1], marks[1]);
  took['back to the first'] = await press(chats[0], marks[0]);
  took['to a new chat'] = await press('/new', 'What should I work on?');
  test.info().annotations.push({ type: 'measured', description: JSON.stringify(took) });
  for (const [name, ms] of Object.entries(took)) expect(ms, name).toBeLessThan(LIMITS.navigationMs);
});

/** Counts what React draws, in the place where its developer tools would listen. */
function countDrawn() {
  type Fiber = { tag: number; flags: number; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null };
  const drawn = { commits: 0, components: 0 };
  // React's tags of function components, `forwardRef` and `memo`, and its flag for one that was called.
  const COMPONENTS = new Set([0, 11, 14, 15]);
  const CALLED = 1;

  const look = (fiber: Fiber, before: Fiber | null) => {
    if (fiber === before) return;
    if (COMPONENTS.has(fiber.tag) && (fiber.flags & CALLED) !== 0) drawn.components++;
    if (before && fiber.child === before.child) return;
    for (let child = fiber.child; child; child = child.sibling) look(child, child.alternate);
  };

  Object.assign(window, {
    drawn,
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      renderers: new Map(),
      supportsFiber: true,
      inject: () => 1,
      onCommitFiberUnmount: () => undefined,
      onCommitFiberRoot: (_id: number, root: { current: Fiber }) => {
        drawn.commits++;
        look(root.current, root.current.alternate);
      },
    },
  });
}

/** What was drawn while `work` went on, and the longest that one picture stayed. */
async function watch(page: Page, work: () => Promise<unknown>) {
  const handle = await page.evaluateHandle(() => {
    const { drawn } = window as unknown as { drawn: { commits: number; components: number } };
    const before = { ...drawn };
    const frames: number[] = [];
    let last = performance.now();
    let isOn = true;

    const tick = (now: number) => {
      frames.push(now - last);
      last = now;
      if (isOn) requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);

    return () => {
      isOn = false;
      frames.sort((a, b) => a - b);

      return {
        commits: drawn.commits - before.commits,
        components: drawn.components - before.components,
        // One in twenty may be late: the machine does other things too.
        frameMs: Math.round(frames[Math.floor(frames.length * 0.95)] ?? 0),
      };
    };
  });

  await work();
  const seen = await handle.evaluate((stop) => stop());
  test.info().annotations.push({ type: 'measured', description: JSON.stringify(seen) });

  return seen;
}

/** Waits until a number stays the same from one look to the next, and returns it. */
async function atRest(read: () => Promise<number>) {
  let last = Number.NaN;
  const look = async () => {
    const before = last;
    last = await read();

    return last - before;
  };
  await expect.poll(look).toBe(0);

  return last;
}

test('a long chat scrolls without drawing anything again, and an answer that comes in draws only itself', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can be slowed down');
  test.setTimeout(40_000);
  await page.addInitScript(countDrawn);
  await signIn(page);
  const chat = await say(page, 'Number 0: report at once');
  const { activeConversationId } = JSON.parse((await change(page, 'GET', `/v1/sessions/${chat}`)).text);
  const messages = `/v1/sessions/${chat}/conversations/${activeConversationId}/messages`;
  const add = (text: string) =>
    change(page, 'POST', messages, { operationId: crypto.randomUUID(), mode: 'followUp', text });
  for (let count = 1; count < TURNS; count++) await add(`Number ${count}: report at once`);
  await page.goto(`/chats/${chat}`);
  const transcript = page.getByRole('region', { name: 'Transcript' });
  await expect(transcript.getByRole('button', { name: 'Copy the answer' })).toHaveCount(TURNS);
  // There is no sandbox in these tests, which the head finds out after a while, and says.
  await expect(page.getByRole('button', { name: 'Sandbox: Not answering' })).toBeVisible({ timeout: 15_000 });
  // Its clock may tick meanwhile, and draw its rows.
  await page.getByRole('button', { name: 'Close the sidebar' }).click();
  const tools = await page.context().newCDPSession(page);
  await tools.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await transcript.hover();
  const commits = () => page.evaluate(() => (window as unknown as { drawn: { commits: number } }).drawn.commits);
  await atRest(commits);

  const scrolled = await watch(page, async () => {
    for (let step = 0; step < 60; step++) await page.mouse.wheel(0, step < 30 ? -400 : 400);
  });
  // At most the button that leads back to the end, and no row.
  expect(scrolled.components).toBeLessThan(TURNS);

  await add('Now report slowly');
  await expect(transcript.getByRole('heading', { name: 'What changed' })).toHaveCount(TURNS + 1);
  await page.mouse.wheel(0, -600);
  const top = () => transcript.evaluate((element) => element.scrollTop);
  const stood = await atRest(top);
  const before = await commits();
  const written = await watch(page, () => expect.poll(commits).toBeGreaterThan(before + 20));
  // The page around the chat, and the one row that grows.
  expect(written.components / written.commits).toBeLessThan(TURNS);
  // Who reads further up stays there.
  expect(await top()).toBe(stood);
});
