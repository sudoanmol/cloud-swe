// A made-up time for everything in this process. It passes only when a test lets it, so a day takes no time, and the same
// steps always happen in the same order. Import this before any code of the server: some of it keeps the functions it finds.

import { mock } from 'bun:test';
import * as files from 'node:fs/promises';

const real = {
  Date,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setImmediate: globalThis.setImmediate,
  sleep: Bun.sleep,
  timeout: AbortSignal.timeout.bind(AbortSignal),
  now: performance.now.bind(performance),
};

/** What passes between two looks at a clock on the wall, whatever the made-up time says. */
export const realNow = real.now;

const START = real.Date.UTC(2026, 0, 1);
// So many turns of the event loop without a call, a timer or a callback mean that everything waits for time to pass.
const QUIET_TURNS = 6;
// Of real time, until everything waits. A whole run may take longer on a busy computer.
const MOST_MS = 15_000;

type Timer = { at: number; order: number; fire: () => void; isServers: boolean };

// Read by the timers and dates of everything in this process, which no test can hand a time to.
let current: Time | undefined;
// Files, keys and the bodies of answers are for real, and take real time.
let atWork = 0;

function real_<A extends unknown[], T>(work: (...given: A) => Promise<T>) {
  return async (...given: A): Promise<T> => {
    atWork++;

    try {
      return await work(...given);
    } finally {
      atWork--;
      current?.stir();
    }
  };
}

class Handle {
  constructor(private readonly timers: Map<Handle, Timer>) {}

  stop() {
    this.timers.delete(this);
  }

  ref() {
    return this;
  }

  unref() {
    return this;
  }
}

export class Time {
  #now = START;
  #order = 0;
  #activity = 0;
  readonly #timers = new Map<Handle, Timer>();

  /** From now on, everything sees this time, until it is disposed of. */
  constructor() {
    // oxlint-disable-next-line typescript/no-this-alias -- see `current`.
    current = this;
  }

  now() {
    return this.#now;
  }

  /** Something happened, so what waits for it gets another turn. */
  stir() {
    this.#activity++;
  }

  after(ms: number, fire: () => void, isServers = false) {
    const handle = new Handle(this.#timers);
    const wait = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    this.#timers.set(handle, { at: this.#now + wait, order: this.#order++, fire, isServers });
    this.stir();

    return handle;
  }

  wait(ms: number) {
    return new Promise<void>((resolve) => this.after(ms, resolve));
  }

  /** Lets everything that can happen now happen. */
  async settle() {
    const began = real.now();
    let quiet = 0;

    while (quiet < QUIET_TURNS) {
      if (real.now() - began > MOST_MS) throw new Error('It never comes to rest');
      const before = this.#activity;
      await new Promise<void>((resolve) => real.setImmediate(resolve));
      quiet = this.#activity === before && atWork === 0 ? quiet + 1 : 0;
    }
  }

  #next(until: number) {
    let next: [Handle, Timer] | undefined;

    for (const entry of this.#timers)
      if (
        entry[1].at <= until &&
        (!next || entry[1].at < next[1].at || (entry[1].at === next[1].at && entry[1].order < next[1].order))
      )
        next = entry;

    return next;
  }

  /** Lets `ms` pass, one timer after the other. `isOver` ends it early. */
  async pass(ms: number, isOver: () => boolean = () => false) {
    const until = this.#now + ms;
    await this.settle();

    for (let next = this.#next(until); next && !isOver(); next = this.#next(until)) {
      const [handle, timer] = next;
      this.#timers.delete(handle);
      this.#now = Math.max(this.#now, timer.at);
      this.stir();
      timer.fire();
      await this.settle();
    }

    if (!isOver()) this.#now = until;
  }

  /** What happens to the timers of a process that dies. */
  dropServers() {
    for (const [handle, { isServers }] of this.#timers) if (isServers) this.#timers.delete(handle);
  }

  [Symbol.dispose]() {
    current = undefined;
  }
}

const setTimer = (fire: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
  current ? current.after(ms, () => fire(...args), true) : real.setTimeout(fire, ms, ...args);

const clearTimer = (handle: unknown) => {
  if (handle instanceof Handle) handle.stop();
  else real.clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
};

function sleep<T>(ms = 0, value?: T, { signal }: { signal?: AbortSignal } = {}) {
  return new Promise<T | undefined>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const handle = setTimer(() => {
      signal?.removeEventListener('abort', stop);
      resolve(value);
    }, ms);

    const stop = () => {
      clearTimer(handle);
      reject(signal?.reason);
    };

    signal?.addEventListener('abort', stop, { once: true });
  });
}

class MadeUpDate extends real.Date {
  constructor(...given: [] | [number | string | Date]) {
    if (given.length === 0) super(MadeUpDate.now());
    else super(...(given as [number]));
  }

  static override now() {
    return current ? current.now() : real.Date.now();
  }
}

Object.assign(globalThis, {
  Date: MadeUpDate,
  setTimeout: setTimer,
  clearTimeout: clearTimer,
  setImmediate: (fire: (...args: unknown[]) => void, ...args: unknown[]) => {
    current?.stir();

    return real.setImmediate(fire, ...args);
  },
});

performance.now = () => (current ? current.now() - START : real.now());
Bun.sleep = (until) => (current ? sleep(Number(until)).then(() => undefined) : real.sleep(until));

AbortSignal.timeout = (ms) => {
  if (!current) return real.timeout(ms);
  const controller = new AbortController();
  setTimer(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);

  return controller.signal;
};

for (const name of ['importKey', 'sign'] as const) {
  const original = crypto.subtle[name].bind(crypto.subtle) as (...given: unknown[]) => Promise<unknown>;
  Object.defineProperty(crypto.subtle, name, { value: real_(original) });
}

// Not `text`, with which the server also listens to a command for as long as it runs.
for (const { prototype } of [Request, Response])
  for (const name of ['json', 'arrayBuffer'] as const) {
    const original = prototype[name] as (this: unknown) => Promise<unknown>;
    Object.defineProperty(prototype, name, {
      value(this: unknown) {
        return real_(() => original.call(this))();
      },
    });
  }

const { mkdir, open, readFile, rename, rm } = files;
void mock.module('node:fs/promises', () => ({
  ...files,
  mkdir: real_(mkdir),
  open: real_(open),
  readFile: real_(readFile),
  rename: real_(rename),
  rm: real_(rm),
}));

void mock.module('node:timers/promises', () => ({ setTimeout: sleep, default: { setTimeout: sleep } }));
