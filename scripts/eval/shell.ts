// Running programs, and the folder everything a benchmark keeps is in.

import { dirname, join } from 'node:path';

export const ROOT = dirname(dirname(import.meta.dirname));

/** Git ignores it: downloaded tasks, results, and what `clean` has to remember. */
export const STATE = join(ROOT, '.eval');

type Options = {
  /** Added to this process's own environment, for a value that must not show in a process list. */
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: ReadableStream<Uint8Array>;
};

const halt = { stopping: false };
const running = new Set<Bun.Subprocess>();

/** Ends what is running, and from here on starts nothing, so nothing new appears while an interrupted run is cleaned up. */
export const stopStarting = () => {
  halt.stopping = true;
  for (const child of running) child.kill();
};

/** Runs a program to its end, whatever its exit code. `cleanup` ones run after an interruption too. */
export async function attempt(command: string[], { env, timeoutMs, stdin }: Options = {}, cleanup = false) {
  if (halt.stopping && !cleanup) throw new Error('Interrupted');

  const child = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stdin: stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });

  running.add(child);

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  running.delete(child);

  return { code, stdout, stderr, timedOut: child.signalCode === 'SIGKILL' };
}

/** Runs a program that must succeed, and returns what it printed. */
export async function sh(command: string[], options: Options = {}): Promise<string> {
  const { code, stdout, stderr } = await attempt(command, options);

  if (code !== 0) {
    const words = command.slice(0, 4).join(' ');
    throw new Error(`\`${words} …\` ended with ${code}: ${(stderr || stdout).trim().slice(-1500)}`);
  }

  return stdout;
}
