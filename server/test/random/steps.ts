// What can happen in one run of the random test, and how often.

import * as fc from 'fast-check';

import type { HostFault } from './boxes.ts';

/** One call that a scripted model makes. */
export type Scripted =
  | { do: 'work'; ms: number; exitCode: number }
  | { do: 'background'; ms: number; wake: boolean }
  | { do: 'delegate'; wait: boolean; turns: Turn[] }
  | { do: 'message'; turns: Turn[] }
  | { do: 'cancel task' | 'stop command' | 'ask' | 'show' };

/** One answer of a scripted model. `isFull` says that the chat has no room for another. */
export type Turn = { calls: Scripted[]; ms: number; isFull: boolean };

export type Step =
  | { kind: 'say'; chat: number; mode: 'reject' | 'steer' | 'followUp'; turns: Turn[] }
  /** To one at work, so that it waits there. */
  | { kind: 'say to subagent'; chat: number; mode: 'steer' | 'followUp'; turns: Turn[] }
  | { kind: 'stop' | 'settle' | 'unsettle'; chat: number }
  /** The person may be done with the chat then, though the agent hasn't read the answer. */
  | { kind: 'answer'; chat: number; isPutAway: boolean }
  /** Whoever sees it may stop the run before the server knows. */
  | { kind: 'lose sandbox'; chat: number; isStopped: boolean }
  | { kind: 'go back'; chat: number; to: number }
  | { kind: 'new chat' | 'restart' | 'sweep' }
  | { kind: 'wait'; ms: number }
  | { kind: 'crash'; writes: number }
  | { kind: 'sandboxes fail'; how: HostFault; calls: number }
  /** It stops, with every sandbox in it. For a while it is away, or back without room for them. A deploy restarts both servers. */
  | { kind: 'sandbox server restarts'; how: 'away' | 'full'; ms: number; isDeploy: boolean }
  | { kind: 'model fails'; status: number; requests: number }
  | { kind: 'key'; isThere: boolean };

const often = <T>(weight: number, arbitrary: fc.Arbitrary<T>) => ({ weight, arbitrary });

type Choice<T> = ReturnType<typeof often<T>>;

/** Each number leaves out about half of the choices, others for each. What is rare among all of them then happens often. */
const some = <T>(choices: Choice<T>[], number: number) => choices.filter((_, at) => (number >> at) & 1);

const workMs = fc.constantFrom(10, 2_000, 30_000, 200_000, 600_000);
const chat = fc.oneof(often(2, fc.constant(0)), often(1, fc.nat(3)));

const turnsOf = (calls: Choice<Scripted>[], most: number): fc.Arbitrary<Turn[]> =>
  fc.array(
    fc.record({
      calls: fc.array(fc.oneof(...calls), { maxLength: 2, size: 'max' }),
      ms: fc.constantFrom(0, 30, 3_000, 40_000),
      isFull: fc.oneof(often(8, fc.constant(false)), often(1, fc.constant(true))),
    }),
    { maxLength: most, size: 'max' },
  );

const work = often<Scripted>(6, fc.record({ do: fc.constant('work'), ms: workMs, exitCode: fc.constantFrom(0, 1) }));

const ownCalls: Choice<Scripted>[] = [
  often(3, fc.constant({ do: 'ask' })),
  often(1, fc.constant({ do: 'show' })),
  often(3, fc.record({ do: fc.constant('background'), ms: workMs, wake: fc.boolean() })),
  // Such as a dev server, which never ends.
  often(1, fc.constant({ do: 'background', ms: 100_000_000_000, wake: false })),
  often(1, fc.constant({ do: 'stop command' })),
];

const callsOf = (number: number): Choice<Scripted>[] => {
  const own = [work, ...some(ownCalls, number)];
  const turns = turnsOf(own, 2);

  return [
    ...own,
    ...some<Scripted>(
      [
        often(4, fc.record({ do: fc.constant('delegate'), wait: fc.boolean(), turns })),
        often(1, fc.record({ do: fc.constant('message'), turns })),
        often(1, fc.constant({ do: 'cancel task' })),
      ],
      number >> ownCalls.length,
    ),
  ];
};

const waits = often<Step>(
  18,
  fc.record({
    kind: fc.constant('wait'),
    ms: fc.oneof(often(5, fc.constantFrom(20, 100, 700, 6_000)), often(1, fc.constantFrom(45_000, 400_000, 4_000_000))),
  }),
);

const others: Choice<Step>[] = [
  often(3, fc.record({ kind: fc.constant('answer'), chat, isPutAway: fc.boolean() })),
  often(3, fc.record({ kind: fc.constant('stop'), chat })),
  often(3, fc.record({ kind: fc.constant('settle'), chat })),
  often(1, fc.record({ kind: fc.constant('unsettle'), chat })),
  often(
    3,
    fc.record({
      kind: fc.constant('say to subagent'),
      chat,
      mode: fc.constantFrom('steer', 'followUp'),
      turns: fc.constant<Turn[]>([]),
    }),
  ),
  often(2, fc.record({ kind: fc.constant('lose sandbox'), chat, isStopped: fc.boolean() })),
  often(1, fc.record({ kind: fc.constant('go back'), chat, to: fc.nat(5) })),
  often(2, fc.constant({ kind: 'restart' })),
  often(1, fc.constant({ kind: 'new chat' })),
  often(1, fc.constant({ kind: 'sweep' })),
  often(2, fc.record({ kind: fc.constant('crash'), writes: fc.nat(12) })),
  often(2, fc.record({ kind: fc.constant('key'), isThere: fc.constantFrom(false, false, false, true) })),
  often(
    2,
    fc.record({
      kind: fc.constant('sandbox server restarts'),
      how: fc.constantFrom('full', 'away'),
      ms: fc.constantFrom(0, 10_000, 200_000, 2_000_000),
      isDeploy: fc.boolean(),
    }),
  ),
  often(
    2,
    fc.record({
      kind: fc.constant('sandboxes fail'),
      how: fc.constantFrom('lost', 'away', 'full', 'late', 'dead'),
      calls: fc.constantFrom(1, 2, 5, 30),
    }),
  ),
  often(
    1,
    fc.record({
      kind: fc.constant('model fails'),
      status: fc.constantFrom(529, 500, 400, 401),
      requests: fc.constantFrom(1, 3, 12),
    }),
  ),
];

function stepsOf(number: number) {
  const modes = fc.constantFrom('steer', 'followUp', 'reject');
  // Whoever answers is asked, and whoever writes to a subagent has one: those have the same places in their lists.
  const turns = turnsOf(callsOf((number >> others.length) | (number & 0b10001)), 3);
  const says = often<Step>(7, fc.record({ kind: fc.constant('say'), chat, mode: modes, turns }));

  return fc.array(fc.oneof(waits, says, ...some(others, number)), { minLength: 1, maxLength: 40, size: 'max' });
}

/** The steps of the run with this number. */
export async function stepsOfRun(number: number) {
  const steps = fc.noBias(fc.nat(2 ** 22 - 1).chain(stepsOf));
  const [found] = await fc.sample(steps, { seed: number, numRuns: 1 });
  if (!found) throw new Error('A run has steps');

  return found;
}

/** Every list that is this one without some of its parts, the biggest cuts first, and then with a shorter list inside a part. */
function* shorter<T>(value: T): Generator<T> {
  if (Array.isArray(value)) {
    const list: unknown[] = value;
    for (let size = list.length; size > 0; size = Math.floor(size / 2))
      for (let end = list.length; end > 0; end -= size) yield list.toSpliced(Math.max(0, end - size), size) as T;
    for (const [at, part] of list.entries()) for (const less of shorter(part)) yield list.with(at, less) as T;
  } else if (typeof value === 'object' && value !== null)
    for (const [name, part] of Object.entries(value))
      for (const less of shorter(part)) yield { ...value, [name]: less };
}

/** The shortest steps that still fail, as far as they are found in time. */
export async function shortest(steps: Step[], fails: (steps: Step[]) => Promise<boolean>) {
  for (const less of shorter(steps)) if (await fails(less)) return shortest(less, fails);

  return steps;
}
