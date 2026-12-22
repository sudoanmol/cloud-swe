/**
 * Path: server/src/tools/scripts.ts
 * Used by: server/src/tools/registry.ts.
 * Purpose: codemode: runs each script the model writes in a worker thread of this process, limits its memory, its compute time and how many run at once, and stops the commands a finished script left running.
 */

import { type CodemodeRun, type CodemodeRunOptions, CodemodeSandbox } from '@earendil-works/pi-codemode';
import type { Extension, ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

import { interruptCommand } from '../sandbox/command-lifecycle.ts';
import { openCommands } from '../sandbox/command-records.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { type ImageStore, storedOutput } from './images.ts';

// Part of what a script resumes with after a restart: Pi ends one that started under another limit.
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
 * Pi's sandbox with a limit on the time a script computes, in all. Pi's own limit is a deadline the script may set, and
 * it would also end a script that only waits on a long command. This one counts from the script's start, and from each
 * result it is given, until the script waits again.
 *
 * At the limit the script always ends. Its thread ends with it, unless it is inside one long built-in call, such as a
 * search through a huge string: Bun can stop that thread only once the call returns, and until then it keeps its place
 * among MAX_SCRIPTS and one CPU core. The server's own thread goes on answering.
 *
 * No close: Pi ends its scripts when it closes, and one cut off that way runs again when Pi next opens.
 */
export class ScriptSandbox extends CodemodeSandbox {
  readonly #computeMs: number;
  readonly #images: ImageStore;

  constructor(computeMs: number, images: ImageStore) {
    super({ memoryLimitBytes: MEMORY_LIMIT_BYTES, acquireWorker: takeThread });
    this.#computeMs = computeMs;
    this.#images = images;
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

    const result = run.result.then(async (outcome) => {
      wait();
      const ended = { ...outcome, output: await storedOutput(this.#images, outcome.output) };

      // Pi takes an abort it didn't ask for as the server shutting down, and would run the script again.
      if (ended.ok || ended.error.kind !== 'aborted' || !limit.signal.aborted) return ended;
      const message = `it computed for ${this.#computeMs / 1000} seconds, the most a script may. Waiting on tools doesn't count.`;

      return { ...ended, error: { kind: 'timeout' as const, message } };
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

/**
 * A script that returned must not leave a command it started running in the sandbox. A script that throws is left
 * alone: Pi replays an interrupted script later, and the replay reattaches to the commands it started.
 * Pi gives a nested call the ID `<parent call ID>/<key>`.
 */
async function stopNestedCommands(host: ToolHost, api: ToolExecutionApi) {
  const children = openCommands(host.store).filter((op) => op.toolCallId.startsWith(`${api.callId}/`));

  if (children.length === 0) return;
  const workspace = await toolWorkspace(host);
  const stopped = await Promise.all(children.map((op) => interruptCommand(host, workspace, op)));

  if (!stopped.every(Boolean)) {
    api.diagnostic({
      severity: 'error',
      code: 'uncertain',
      message: 'A nested remote command could not be confirmed stopped',
    });
  }
}

export function scriptTool(host: ToolHost, images: ImageStore): Extension {
  const codemode = createCodemodeExtension({
    sandbox: new ScriptSandbox(host.env.SCRIPT_COMPUTE_MS, images),
    // Scripts call no model.
    models: false,
  });

  return {
    ...codemode,
    tools: codemode.tools?.map((tool): ToolRegistration => ({
      ...tool,
      async execute(args, api, context) {
        const result = await tool.execute(args, api, context);
        await stopNestedCommands(host, api);

        return result;
      },
    })),
  };
}
