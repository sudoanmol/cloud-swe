// The rules `tests/*` as `bun run lint` runs them: the repository's own settings, on made-up files in a folder of their
// own. A line that must be reported ends in `// !`.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { z } from 'zod';

const Report = z.object({
  diagnostics: z.array(
    z.object({
      code: z.string().optional(),
      message: z.string(),
      filename: z.string(),
      labels: z.array(z.object({ span: z.object({ line: z.number() }) })),
    }),
  ),
});

const SERVER = 'server/test/made-up.test.ts';
const E2E = 'web/e2e/made-up.e2e.ts';
const cases: { rule: string; name: string; path: string; source: string }[] = [];
let found: z.infer<typeof Report>['diagnostics'] = [];
let root = '';

/** Each case is a file with a name of its own, beside the path it is given. */
const fileOf = (index: number, path: string) => join(dirname(path), `case-${index}-${path.split('/').at(-1)}`);

function check(rule: string, name: string, source: string, path = SERVER) {
  const index = cases.push({ rule, name, path, source }) - 1;

  test(`${rule}: ${name}`, () => {
    const lines = found
      .filter(({ filename }) => filename.endsWith(fileOf(index, path)))
      // A rule that fails has no code, and says the line itself if it means to.
      .filter(({ code }) => code === undefined || code === `tests(${rule})`)
      .map(({ labels, message }) => labels[0]?.span.line ?? Number(/Line (\d+):/.exec(message)?.[1]));

    const wanted = source.split('\n').flatMap((line, at) => (line.endsWith('// !') ? [at + 1] : []));
    expect(lines.toSorted((a, b) => a - b)).toEqual(wanted);
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'lint-tests-'));
  const repository = join(import.meta.dir, '..');

  for (const file of ['.oxlintrc.json', 'scripts/lint-lists.mjs', 'scripts/lint-tests.mjs'])
    cpSync(join(repository, file), join(root, file));

  for (const [index, { path, source }] of cases.entries()) {
    const file = join(root, fileOf(index, path));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }

  const { stdout } = Bun.spawnSync([process.execPath, 'lint', '--format', 'json'], { cwd: root });
  found = Report.parse(JSON.parse(stdout.toString())).diagnostics;
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const REAL_TIME = 'no-real-time-wait';

check(
  REAL_TIME,
  'every way to sleep',
  `import { sleep as nap } from 'bun';
import { setTimeout } from 'node:timers/promises';
import { setTimeout as delay } from 'timers/promises';
import * as timers from 'node:timers/promises';
await Bun.sleep(5); // !
await nap(5); // !
await setTimeout(5); // !
await delay(5); // !
await timers.setTimeout(5); // !
await scheduler.wait(5); // !
await Promise.race([work(), Bun.sleep(5)]); // !`,
);
check(
  REAL_TIME,
  'a timer that ends a promise or fires on a delay',
  `import { setTimeout as rawTimeout } from 'node:timers';
await new Promise((resolve) => setTimeout(resolve, 5)); // !
await new Promise<void>((resolve) => {
  globalThis.setTimeout(() => resolve(), 5); // !
});
const gate = Promise.withResolvers<void>();
setTimeout(gate.resolve, 200); // !
rawTimeout(() => gate.resolve(), 200); // !`,
);
check(
  REAL_TIME,
  'a cancellable timer handle or zero-delay macrotask',
  `const limit = setTimeout(() => gate.reject(new Error('timeout')), 5000);
clearTimeout(limit);
setTimeout(() => seen.push(1));
clock.setTimeout(5);`,
);
check(REAL_TIME, 'Playwright', `await page.waitForTimeout(500); // !\nawait page.waitForURL('/');`, E2E);
check(REAL_TIME, 'a helper of the browser tests', `await page.waitForTimeout(500); // !`, 'web/e2e/made-up.ts');
check(REAL_TIME, 'an Effect that sleeps on the real clock', `await Effect.runPromise(Effect.sleep(5)); // !`);
check(
  REAL_TIME,
  'a made-up clock that nothing moves',
  `import { TestClock } from 'effect/testing';
const clock = TestClock.make();
await Effect.runPromise(Effect.sleep(5)); // !`,
);
check(
  REAL_TIME,
  'a made-up clock that is moved',
  `import { TestClock } from 'effect/testing';
Effect.runFork(Effect.sleep(5));
await Effect.runPromise(TestClock.adjust(5));`,
);
check(
  REAL_TIME,
  'a made-up clock of its own that is moved',
  `import { TestClock } from 'effect/testing';
const clock = await Effect.runPromise(TestClock.make());
Effect.runFork(Effect.sleep(5));
await Effect.runPromise(clock.setTime(5));`,
);
check(
  REAL_TIME,
  'a wait that says why',
  `// oxlint-disable-next-line tests/no-real-time-wait -- a quiet period: no command may start.
await Bun.sleep(5);`,
);

for (const path of [
  'server/src/made-up.ts',
  'server/test/live/made-up.test.ts',
  'server/test/random/made-up.test.ts',
  'server/test/support/made-up.test.ts',
])
  check(
    REAL_TIME,
    `leaves ${path} alone`,
    'await Bun.sleep(5);\nawait new Promise((end) => setTimeout(end, 5));',
    path,
  );

const POLLING = 'no-polling-loop';

check(
  POLLING,
  'loops that ask until it is so',
  `import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
while (room.blocked()) await Bun.sleep(5); // !
do { await delay(5); } while (!isDone()); // !
for (;;) { // !
  if (isDone()) break;
  await turn();
}
for (let tries = 0; tries < 50; tries++) { // !
  if (isDone()) return;
  await sleep(5);
}
for (const pause of [1, 10, 100]) { // !
  if (isDone()) break;
  await Bun.sleep(pause);
}
while (Date.now() < deadline) await Promise.resolve(); // !
while (!isDone()) await new Promise((resolve) => setTimeout(resolve, 5)); // !
while (!isDone()) await new Promise(setImmediate); // !
while (events.length < 1) await page.waitForTimeout(5); // !`,
);
check(
  POLLING,
  'loops in an Effect',
  `const until = Effect.gen(function* () {
  while (!isDone()) yield* Effect.yieldNow; // !
  while (true) { // !
    yield* Effect.sleep(5);
    if (isDone()) return;
  }
});`,
);
check(
  POLLING,
  'a fixed number of turns',
  `for (let turn = 0; turn < count; turn++) await setImmediate();
for (let left = 3; left > 0; left -= 1) await Bun.sleep(5);
let turns = 0;
while (turns < 3) { await Bun.sleep(5); turns += 1; }
for (const pause of pauses) await Bun.sleep(pause);`,
);
check(
  POLLING,
  'loops that wait for the event itself',
  `while (!marked) marked = isMarker(await stream.read());
while (!matches(last)) {
  await new Promise((resolve) => {
    const limit = setTimeout(resolve, 1000);
    waiters.add(() => { clearTimeout(limit); resolve(); });
  });
}
while (queue.length > 0) queue.shift()(() => Bun.sleep(5));`,
);
check(
  POLLING,
  'a live test',
  'while (await isThere()) await Bun.sleep(1000); // !',
  'server/test/live/made-up.test.ts',
);

for (const path of ['server/test/random/made-up.test.ts', 'server/test/support/made-up.test.ts'])
  check(POLLING, `leaves ${path} alone`, 'while (!isDone()) await Bun.sleep(5);', path);

const CLOCK = 'no-wall-clock';

check(
  CLOCK,
  'every way to read the clock',
  `const at = Date.now(); // !
const now = new Date().toISOString(); // !
const text = Date(); // !
const { now: readNow } = Date; // !
const since = performance.now(); // !
const [seconds] = process.hrtime(); // !
const exact = process.hrtime.bigint(); // !
const same = globalThis.Date.now(); // !`,
);
check(
  CLOCK,
  'a fixed time, and the start of a made-up clock',
  `const at = new Date('2026-01-01T00:00:00Z');
const day = new Date(0).toISOString();
const then = Date.parse('2026-01-01');
t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
setSystemTime(new Date());
const told = clock.now();`,
);

for (const path of [
  'server/test/live/made-up.test.ts',
  'server/test/random/made-up.test.ts',
  'server/test/support/made-up.test.ts',
  'web/src/made-up.ts',
])
  check(CLOCK, `leaves ${path} alone`, 'const at = [Date.now(), new Date(), performance.now()];', path);

const FRAMES = 'no-frame-waits';

const frames = `requestAnimationFrame(look); // !
await new Promise((resolve) => window.requestAnimationFrame(resolve)); // !
await new Promise(requestAnimationFrame); // !
panel.addEventListener('transitionend', done); // !
panel.addEventListener('animationend', done, { once: true }); // !
panel.addEventListener('click', done);
cancelAnimationFrame(frame);
await expect(panel).toBeVisible();`;

check(FRAMES, 'frames and ends of transitions', frames, E2E);
check(FRAMES, 'a helper of the browser tests', frames, 'web/e2e/made-up.ts');
check(FRAMES, 'a unit test of the web app', frames, 'web/test/made-up.test.ts');
check(FRAMES, 'leaves the app itself alone', frames.replaceAll(' // !', ''), 'web/src/made-up.ts');

const REASON = 'require-suppression-reason';

const suppressions = `// oxlint-disable-next-line no-console // !
console.log(1); // oxlint-disable-line no-console // !
// eslint-disable-next-line no-console // !
/* oxlint-disable-next-line no-console -- */ // !
// A reason above is not enough.
/* oxlint-disable no-console */ // !
// oxlint-disable-next-line no-console -- the one log sink.
/* oxlint-disable no-console -- a script. */
// oxlint-disable-next-line tests/no-wall-clock, no-console -- two rules, one reason.
/* oxlint-enable no-console */
// Write oxlint-disable-next-line with a reason.
const text = '// oxlint-disable-next-line no-console';`;

// A comment that turns off everything must not turn off the report on itself.
for (const source of [
  '/* oxlint-disable */ // !\nwork();',
  'work();\n/* oxlint-disable */ // !',
  'work(); /* oxlint-disable-line */ // !',
  '/* oxlint-disable no-console, tests/require-suppression-reason */ // !',
])
  check(REASON, `is not hidden by ${JSON.stringify(source)}`, source);

for (const path of ['server/src/made-up.ts', 'web/src/made-up.tsx', 'scripts/made-up.mjs', SERVER])
  check(REASON, `comments in ${path}`, suppressions, path);

const SKIPS = 'no-unreasoned-skip';

check(
  SKIPS,
  'skips that say nothing',
  `test.skip('one', () => {}); // !
it.skip('two', () => {}); // !
describe.skip('three', () => {}); // !
test.describe.skip('four', () => {}); // !
test.skip.each([1])('five', () => {}); // !
test.fixme('fixme', () => {}); // !
test.todo('todo'); // !
test('opt-skip', { skip: true }, () => {}); // !
// Too far away.

test.skip('six', () => {}); // !
//
test.skip('seven', () => {}); // !
// oxlint-disable-next-line no-console -- it says nothing of the skip.
test.skip('eight', () => {}); // !`,
);
check(
  SKIPS,
  'skips that say why',
  `// Boat refuses a second login until its next release.
test.skip('one', () => {});
// Waiting on provider fix.
test('opt-skip-comment', { skip: true }, () => {});
test('opt-skip-reason', { skip: 'Needs real key' }, () => {});
test('opt-skip-cond', { skip: !process.env.KEY }, () => {});
/** The double has no GraphQL. */
describe.skip('two', () => {});
test.skipIf(!process.env.KEY)('three', () => {});
stream.skip(5);
t.skip();`,
);
check(
  SKIPS,
  "Playwright's own reason",
  `test('one', ({ isMobile }) => {
  test.skip(isMobile, 'A phone has no room for it.');
  test.skip(isMobile); // !
  test.skip(isMobile, ''); // !
  test.skip(); // !
});`,
  E2E,
);
