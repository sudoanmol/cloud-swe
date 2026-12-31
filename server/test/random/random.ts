// The server's own code, with random steps in a random order: `bun run random`. MINUTES says for how long, and RUN plays
// one run again by its number.

import { expect, test } from 'bun:test';

import { type Step, shortest, stepsOfRun } from './steps.ts';
import { realNow } from './time.ts';
import { ONE_OF_EACH_PAYER, World } from './world.ts';

const minutes = Number(process.env.MINUTES ?? 1);
const again = process.env.RUN;
const first = again ? Number(again) : Math.floor(Math.random() * 2 ** 31);
const SHORTEN_MS = 60_000;

/** An error without the numbers in it, which are others with fewer steps. */
const kindOf = (error: string) => error.replaceAll(/[0-9a-f-]{8,}|\d+/g, '');

/** What went wrong, and all that happened before. */
async function play(number: number, steps: Step[]) {
  await using world = new World(number);

  try {
    await world.start();
    for (const step of steps) await world.do(step);
    await world.end();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), log: world.log };
  }

  return undefined;
}

/** The same failure with as few steps as can be found in a minute. */
async function explain(number: number, all: Step[], whole: { error: string; log: string[] }) {
  const until = realNow() + SHORTEN_MS;
  let failure = whole;

  const steps = await shortest(all, async (less) => {
    const next = realNow() < until ? await play(number, less) : undefined;
    failure = next ?? failure;

    return next !== undefined;
  });

  return [
    `Run ${number} fails: ${failure.error}`,
    `The same again: RUN=${number} bun run random`,
    ...(kindOf(failure.error) === kindOf(whole.error)
      ? []
      : [`With all its steps it failed another way: ${whole.error}`]),
    `The shortest steps found, of ${all.length}:`,
    ...steps.map((step) => `  ${JSON.stringify(step)}`),
    'What happened in them:',
    ...failure.log,
  ].join('\n');
}

test('whatever happens in whatever order, nothing is lost and nothing is done twice', async () => {
  // What is imported at the first use of each provider takes real time, which must not be in a run.
  for (const number of ONE_OF_EACH_PAYER) await play(number, [{ kind: 'say', chat: 0, mode: 'reject', turns: [] }]);
  const start = realNow();
  let number = first;

  do {
    const steps = await stepsOfRun(number);
    const failure = await play(number, steps);

    if (failure) {
      console.log(`Failed after ${Math.round((realNow() - start) / 1000)} s and ${number - first + 1} runs`);
      expect.unreachable(await explain(number, steps, failure));
    }

    number++;
  } while (!again && realNow() - start < minutes * 60_000);

  console.log(`Runs ${first} to ${number - 1}: ${number - first} in ${Math.round((realNow() - start) / 1000)} s`);
});
