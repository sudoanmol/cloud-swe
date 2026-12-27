import { type CodemodeRun, type CodemodeRunOptions, CodemodeSandbox } from '@earendil-works/pi-codemode';

const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * How many scripts run at once, over all sessions. Each holds its thread until it ends, even while it waits on a tool:
 * about 8 MB of the server's memory, and up to 40 MB once its heap is full (measured on Bun 1.5).
 */
export const MAX_SCRIPTS = 8;
let threads = 0;

/** Takes a thread for a script, or throws what the model reads. The release runs once the thread has really ended. */
function takeThread() {
  if (threads >= MAX_SCRIPTS) {
    throw new Error(
      `${MAX_SCRIPTS} scripts are already running, the most this server allows. Try again once one has ended, or call the tools directly.`,
    );
  }

  threads++;

  return () => {
    threads--;
  };
}

/**
 * Runs scripts in QuickJS, a JavaScript engine compiled to WebAssembly, each in a thread and a heap of its own: nothing
 * of the server is in reach but the calls it answers.
 *
 * It limits the time a script computes, in all, and not how long it waits on a tool. The clock runs from the script's
 * start, and from each result it is given, until the script waits again. At the limit the script always ends. Its thread
 * ends with it, unless it is inside one long built-in call, such as a search through a huge string: Bun can stop that
 * thread only once the call returns, and until then it keeps its place among MAX_SCRIPTS and one CPU core. The server's
 * own thread goes on answering.
 */
export class ScriptSandbox extends CodemodeSandbox {
  readonly #computeMs: number;

  constructor(computeMs: number) {
    super({ memoryLimitBytes: MEMORY_LIMIT_BYTES, acquireWorker: takeThread });
    this.#computeMs = computeMs;
  }

  override start(code: string, options: CodemodeRunOptions): CodemodeRun {
    const limit = new AbortController();
    let computed = 0;
    let since = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The number of the newest result the script was given.
    let given = 0;

    const compute = () => {
      if (timer) return;
      since = performance.now();
      timer = setTimeout(() => limit.abort(), Math.max(0, this.#computeMs - computed));
    };

    const wait = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      computed += performance.now() - since;
    };

    const run = super.start(code, {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, limit.signal]) : limit.signal,
      onStarted(fingerprint) {
        compute();
        options.onStarted?.(fingerprint);
      },
      onIdle(seq, issued) {
        if (seq === given) wait();
        options.onIdle?.(seq, issued);
      },
    });

    const result = run.result.then((outcome) => {
      wait();

      if (outcome.ok || outcome.error.kind !== 'aborted' || !limit.signal.aborted) return outcome;
      const message = `The script computed for ${this.#computeMs / 1000} seconds, the most it may. Waiting on tools doesn't count.`;

      return { ...outcome, error: { kind: 'timeout' as const, message } };
    });

    return {
      result,
      get finished() {
        return run.finished;
      },
      deliver(seq, now, id, outcome) {
        run.deliver(seq, now, id, outcome);
        given = seq;
        compute();
      },
    };
  }
}
