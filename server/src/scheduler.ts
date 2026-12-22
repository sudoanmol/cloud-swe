/**
 * Path: server/src/scheduler.ts
 * Used by: server/src/services.ts, server/src/sandbox/{command-lifecycle,host}.ts, server/src/sessions/controller.ts.
 * Purpose: Work the server repeats on a timer. Nothing about a job is stored: after a restart, whoever owns the work it was doing starts it again.
 */

import { logFault } from './errors.ts';

export class Job {
  private readonly name: string;
  private readonly step: () => Promise<boolean>;
  private readonly everyMs: number;
  private readonly firstAfterMs: number;
  private timer: { handle: ReturnType<typeof setTimeout>; at: number } | undefined;
  private running: Promise<void> | undefined;
  // Asked for again while a step runs, so another follows whatever that step returns.
  private again = false;
  private stopped = false;

  /** `step` returns whether to run again after `everyMs`. The first run waits `firstAfterMs` (`everyMs` by default). */
  constructor(options: { name: string; step: () => Promise<boolean>; everyMs: number; firstAfterMs?: number }) {
    this.name = options.name;
    this.step = options.step;
    this.everyMs = options.everyMs;
    this.firstAfterMs = options.firstAfterMs ?? options.everyMs;
  }

  /** Makes sure the step runs within `firstAfterMs`. Asking again changes nothing. */
  watch(): void {
    if (this.running) this.again = true;
    else this.arm(this.firstAfterMs);
  }

  /** Whether a run is planned or going on. */
  get active(): boolean {
    return this.timer !== undefined || this.running !== undefined;
  }

  /** Runs the step no more, and waits for one that is running. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer?.handle);
    this.timer = undefined;
    await this.running;
  }

  /** Never later than a run already planned. */
  private arm(ms: number) {
    const at = Date.now() + ms;

    if (this.stopped || (this.timer && this.timer.at <= at)) return;
    clearTimeout(this.timer?.handle);
    this.timer = { at, handle: setTimeout(() => this.start(), ms) };
  }

  private start() {
    this.timer = undefined;

    this.running = this.run().then((more) => {
      this.running = undefined;

      if (this.again) this.arm(this.firstAfterMs);
      else if (more) this.arm(this.everyMs);
      this.again = false;
    });
  }

  // An unreachable sandbox or provider must not end the job. A step that fails every time is logged on each try, so it
  // can't loop unseen.
  private async run(): Promise<boolean> {
    try {
      return await this.step();
    } catch (cause) {
      if (cause instanceof Error) logFault(`Job ${this.name} failed`, cause);

      return true;
    }
  }
}
