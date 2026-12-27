import { fileURLToPath } from 'node:url';

import type * as serverCode from './server-code.ts';

type ServerCode = typeof serverCode;

const entry = fileURLToPath(new URL('./server-code.ts', import.meta.url));
const built = await Bun.build({ entrypoints: [entry], target: 'bun', format: 'cjs', packages: 'external' });
const code = await built.outputs[0]?.text();
if (code === undefined) throw new Error('The server could not be built');
// oxlint-disable-next-line eslint/no-eval -- the server's own code, as one function.
const evaluate = (0, eval)(code) as (exports: object, require: (name: string) => unknown, module: object) => void;

// The packages keep nothing of a chat, so every process has the same ones.
const names = new Set([...code.matchAll(/require\("([^"]+)"\)/g)].map(([, name = '']) => name));
const packages = new Map(
  await Promise.all([...names].map(async (name) => [name, await import(Bun.resolveSync(name, entry))] as const)),
);

/** The server's code as a new process has it: nothing that it keeps in memory is left from the process before. */
export function newProcess(): ServerCode {
  const module = { exports: {} };
  evaluate(module.exports, (name) => packages.get(name), module);

  return module.exports as ServerCode;
}
