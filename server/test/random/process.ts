import { fileURLToPath } from 'node:url';

import type { MemoryFs } from './memory-fs.ts';
import type * as serverCode from './server-code.ts';
import { fakeTimersPromises } from './time.ts';

type ServerCode = typeof serverCode;

const FORBIDDEN_MODULES = new Set([
  'child_process',
  'node:child_process',
  'dgram',
  'node:dgram',
  'dns',
  'node:dns',
  'http',
  'node:http',
  'http2',
  'node:http2',
  'net',
  'node:net',
  'timers',
  'node:timers',
  'tls',
  'node:tls',
  'worker_threads',
  'node:worker_threads',
]);

const FORBIDDEN_BUN = new Set(['write', 'spawn', 'spawnSync', 'connect', 'listen', 'serve']);
const ALLOWED_BUN_FILE_PROPS = new Set<PropertyKey>(['type', Symbol.toStringTag]);

const entry = fileURLToPath(new URL('./server-code.ts', import.meta.url));
const built = await Bun.build({ entrypoints: [entry], target: 'bun', format: 'cjs', packages: 'external' });
const code = await built.outputs[0]?.text();
if (code === undefined) throw new Error('The server could not be built');

// Inject per-process `console` and fail-closed `Bun` so a dead/crashed server never leaks logs into another run and
// untracked Bun I/O throws immediately instead of racing the fake clock.
// oxlint-disable-next-line eslint/no-eval -- the server's own code, as one function.
const evaluate = (0, eval)(`(function(console, Bun) { return (\n${code}\n); })`) as (
  scopedConsole: Console,
  scopedBun: typeof Bun,
) => (exports: object, require: (name: string) => unknown, module: object) => void;

const names = new Set([...code.matchAll(/require\("([^"]+)"\)/g)].map(([, name = '']) => name));

for (const name of names)
  if (FORBIDDEN_MODULES.has(name))
    throw new Error(`Untracked I/O module in random test bundle: '${name}' is not allowed`);

const packages = new Map(
  await Promise.all([...names].map(async (name) => [name, await import(Bun.resolveSync(name, entry))] as const)),
);

const guardedHttps = packages.has('https')
  ? new Proxy(packages.get('https') as object, {
      get(target, prop, receiver) {
        if (prop === 'request' || prop === 'get')
          return () => {
            throw new Error(`Untracked network I/O in random test: https.${String(prop)} is not allowed`);
          };

        return Reflect.get(target, prop, receiver);
      },
    })
  : undefined;

const failClosedBun = new Proxy(Bun, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && FORBIDDEN_BUN.has(prop))
      return () => {
        throw new Error(`Untracked I/O in random test: Bun.${prop} is not allowed`);
      };

    if (prop === 'file')
      return (...args: Parameters<typeof Bun.file>) => {
        const file = target.file(...args);

        return new Proxy(file, {
          get(fileTarget, fileProp, fileReceiver) {
            if (ALLOWED_BUN_FILE_PROPS.has(fileProp)) return Reflect.get(fileTarget, fileProp, fileReceiver);

            throw new Error(`Untracked async I/O in random test: Bun.file().${String(fileProp)} is not allowed`);
          },
        });
      };

    return Reflect.get(target, prop, receiver);
  },
});

export type ProcessContext = {
  fs: MemoryFs;
  onError: (line: string) => void;
};

/** The server's code as a new process has it: nothing that it keeps in memory is left from the process before. */
export function newProcess({ fs, onError }: ProcessContext): ServerCode {
  const scopedConsole = Object.assign(Object.create(console) as Console, {
    error: (line: unknown) => onError(String(line)),
  });

  const module = { exports: {} };

  evaluate(scopedConsole, failClosedBun)(
    module.exports,
    (name) => {
      if (name === 'fs' || name === 'node:fs') return fs.sync;
      if (name === 'fs/promises' || name === 'node:fs/promises') return fs.promises;
      if (name === 'timers/promises' || name === 'node:timers/promises') return fakeTimersPromises;
      if (name === 'https' && guardedHttps) return guardedHttps;

      return packages.get(name);
    },
    module,
  );

  return module.exports as ServerCode;
}
