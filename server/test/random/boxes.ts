// In-memory sandbox provider for the random test, speaking the Docker double's HTTP API: its sandboxes, the files the app
// server reads and writes there, and the commands under `sandbox-exec supervise`. A command here does nothing but take time.

import { Buffer } from 'node:buffer';

import { z } from 'zod';

import type { Time } from './time.ts';

export const HOST_URL = 'https://sandboxes.test';

const ROOT = '/workspace';
const BEAT_MS = 200;

const Intent = z.looseObject({
  identity: z.unknown(),
  command: z.string(),
  timeoutSeconds: z.number().optional(),
  prefix: z.string(),
});

const Owner = z.looseObject({ installationId: z.string(), chat: z.string() });

/** What a scripted command does: it takes this long and ends with this code. */
export type Work = { number: number; ms: number; exitCode: number };

/** The text of a command that a scripted model runs. */
export const workText = ({ number, ms, exitCode }: Work) => `work ${number} ${ms} ${exitCode}`;

const WORK = /^work (\d+) (\d+) (\d+)$/;

type Command = Work & {
  identity: unknown;
  /** On the sandbox's own clock, which stands still while it sleeps. */
  startedAt: number;
  timeoutMs: number;
  cancelledAt: number | undefined;
  heard: (() => void)[];
};

class Box {
  state: 'running' | 'stopped' | 'deleted' = 'running';
  readonly files = new Map<string, string>();
  readonly commands = new Map<string, Command>();
  workingUntil = 0;
  awakeUntil: number;
  #idleMs = 3_600_000;
  #slept = 0;
  #sleptSince = 0;

  constructor(
    readonly id: string,
    readonly owner: z.infer<typeof Owner>,
    readonly startedAt: number,
    private readonly time: Time,
  ) {
    this.awakeUntil = startedAt + this.#idleMs;
  }

  /** The time inside. */
  clock() {
    return (this.state === 'stopped' ? this.#sleptSince : this.time.now()) - this.#slept;
  }

  end({ startedAt, ms, timeoutMs, cancelledAt = Infinity }: Command) {
    const at = Math.min(startedAt + ms, startedAt + timeoutMs, cancelledAt);
    const how = at === cancelledAt ? 'cancelled' : at === startedAt + ms ? 'exit' : 'timeout';

    return { at, how };
  }

  report(command: Command) {
    const { identity, number, startedAt, exitCode } = command;
    const { at, how } = this.end(command);
    const now = this.clock();
    const output = `Output ${number}\n`;
    const written = { identity, output, outputBytes: output.length, outputNewlines: 1 };

    return JSON.stringify(
      now < at
        ? { ...written, kind: 'running', heartbeat: Math.floor((now - startedAt) / BEAT_MS) }
        : { ...written, kind: 'exited', exitCode: how === 'exit' ? exitCode : 130, termination: how },
    );
  }

  /** Tells whoever listens of the commands that have ended, and comes back for the next. */
  watch() {
    if (this.state !== 'running') return;

    for (const command of this.commands.values()) {
      if (command.heard.length === 0) continue;
      const left = this.end(command).at - this.clock();
      if (left <= 0) this.hangUp(command);
      else if (Number.isFinite(left)) this.time.after(left, () => this.watch());
    }
  }

  hangUp(command: Command) {
    for (const end of command.heard.splice(0)) end();
  }

  marksWorking(ms: number) {
    this.workingUntil = this.time.now() + ms;
    this.awakeUntil = this.workingUntil + this.#idleMs;
    this.#sleepLater();
  }

  marksIdle(ms: number) {
    this.#idleMs = ms;
    this.awakeUntil = this.time.now() + ms;
    this.#sleepLater();
  }

  #sleepLater() {
    this.time.after(Math.max(this.workingUntil, this.awakeUntil) - this.time.now(), () => {
      if (this.time.now() >= this.awakeUntil) this.sleep('idle');
    });
  }

  sleep(because: 'asked' | 'room' | 'idle') {
    if (this.state !== 'running' || (because !== 'asked' && this.time.now() < this.workingUntil)) return;
    this.#sleptSince = this.time.now();
    this.state = 'stopped';
    for (const command of this.commands.values()) this.hangUp(command);
  }

  wake() {
    if (this.state !== 'stopped') return;
    this.#slept += this.time.now() - this.#sleptSince;
    this.state = 'running';
    this.watch();
  }

  delete() {
    this.state = 'deleted';
    for (const command of this.commands.values()) this.hangUp(command);
  }
}

/**
 * What goes wrong with a call: `lost` is done, but nobody hears of it. `away` is not done, and something in front of the
 * server says so. `full` is no memory for one more sandbox. `late` takes a while.
 */
export type HostFault = 'lost' | 'away' | 'full' | 'late' | 'dead';

const refuse = (status: number, error: string) => Response.json({ error }, { status });

export class Boxes {
  readonly all = new Map<string, Box>();
  /** Every command that began, by its number. */
  readonly begun: { number: number; box: Box; command: Command }[] = [];
  /** What goes wrong with the next calls. */
  faults: HostFault[] = [];
  /** What goes wrong with every call until then. */
  outage: { how: HostFault; until: number } = { how: 'away', until: 0 };
  /** When a call last went wrong, or a sandbox went. */
  failedAt = 0;
  readonly #deleted = new Set<string>();

  constructor(
    private readonly time: Time,
    private readonly delay: () => number,
  ) {}

  living() {
    return [...this.all.values()].filter(({ state }) => state !== 'deleted');
  }

  lose(id: string) {
    this.all.get(id)?.delete();
    this.#deleted.add(id);
  }

  /** Whether nothing has gone wrong with a sandbox for a while. */
  isHealthy() {
    return this.time.now() - this.failedAt > 10 * 60_000;
  }

  /** Every sandbox is put to sleep, and for a while none can be used. */
  restart(how: HostFault, ms: number) {
    for (const box of this.living()) box.sleep('asked');
    this.failedAt = this.time.now();
    this.outage = { how, until: this.failedAt + ms };
  }

  /** The app server died, so nobody listens any more. */
  forgetListeners() {
    for (const box of this.all.values()) for (const command of box.commands.values()) command.heard = [];
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [, , id = '', route = ''] = url.pathname.split('/');
    const body = request.method === 'GET' ? '' : Buffer.from(await request.arrayBuffer()).toString();
    const fault = this.time.now() < this.outage.until ? this.outage.how : this.faults.shift();
    if (fault) this.failedAt = this.time.now();
    await this.time.wait(this.delay() + (fault === 'late' ? 20_000 : 0));

    if (fault === 'away') return new Response('from a proxy', { status: 502 });

    const needsRoom = (request.method === 'PUT' && !route) || route === 'resume';

    if (fault === 'full' && needsRoom && this.all.get(id)?.state !== 'running') return refuse(503, 'no_memory');
    if (fault === 'dead') return new Promise(() => undefined);
    const answer = this.#act(request.method, id, route, url.searchParams, body);
    await this.time.wait(this.delay());

    return fault === 'lost' ? new Response('from a proxy', { status: 502 }) : answer;
  }

  #make(id: string, body: string) {
    if (this.#deleted.has(id)) return undefined;
    const box = new Box(id, Owner.parse(JSON.parse(body)), this.time.now(), this.time);
    this.all.set(id, box);

    return box;
  }

  #act(method: string, id: string, route: string, query: URLSearchParams, body: string): Response {
    if (!id)
      return Response.json(
        this.living()
          .filter(({ owner }) => owner.installationId === query.get('installationId'))
          .map((box) => ({ sandboxId: box.id, installationId: box.owner.installationId, startedAt: box.startedAt })),
      );

    const known = this.all.get(id);
    const box = known?.state === 'deleted' ? undefined : known;
    const state = () => Response.json({ state: this.all.get(id)?.state });

    if (method === 'PUT' && !route) return box || this.#make(id, body) ? state() : refuse(410, 'deleted');

    if (method === 'DELETE') {
      this.lose(id);

      return Response.json({ state: 'stopped' });
    }

    if (!box) return this.#deleted.has(id) ? refuse(410, 'deleted') : refuse(404, 'not_found');

    if (!route) return state();
    if (route === 'headers') return Response.json({});

    if (route === 'resume') {
      box.wake();
      box.marksWorking(z.looseObject({ ttlSeconds: z.number() }).parse(JSON.parse(body)).ttlSeconds * 1000);

      return state();
    }

    if (box.state !== 'running') return refuse(409, 'not_running');

    switch (route) {
      case 'ttl':
        box.marksIdle(z.looseObject({ ttlSeconds: z.number() }).parse(JSON.parse(body)).ttlSeconds * 1000);

        return state();
      case 'stop':
        box.sleep('asked');

        return state();
      default:
        return this.#inside(box, `${method} ${route}`, query.get('path') ?? '', body);
    }
  }

  #inside(box: Box, call: string, path: string, body: string): Response {
    switch (call) {
      case 'GET info':
        return Response.json({ name: 'workspace', path: ROOT, kind: 'directory', size: 0, mtimeMs: 0 });
      case 'GET file': {
        const command = path.endsWith('.json') && box.commands.get(path.slice(0, -5));
        const text = command ? box.report(command) : box.files.get(path);
        if (text === undefined) return refuse(404, 'not_found');

        return Response.json({ content: text });
      }
      case 'GET bytes': {
        const command = path.endsWith('.json') && box.commands.get(path.slice(0, -5));
        const text = command ? box.report(command) : box.files.get(path);
        if (text === undefined) return refuse(404, 'not_found');

        return new Response(text, { headers: { 'Content-Length': String(Buffer.byteLength(text)) } });
      }

      case 'POST file': {
        const write = z
          .looseObject({ path: z.string(), content: z.string(), base64: z.boolean().optional() })
          .parse(JSON.parse(body));
        const text = write.base64 ? Buffer.from(write.content, 'base64').toString() : write.content;
        box.files.set(write.path, text);
        const command = write.path.endsWith('.cancel') && box.commands.get(write.path.slice(0, -7));

        if (command) {
          command.cancelledAt ??= box.clock();
          box.watch();
        }

        return Response.json({});
      }

      case 'POST directory':
        return Response.json({});
      case 'POST exec':
        return this.#exec(box, z.looseObject({ command: z.string() }).parse(JSON.parse(body)).command);
      case 'POST commands':
        return this.#begin(
          box,
          z.looseObject({ command: z.string(), heard: z.boolean().optional() }).parse(JSON.parse(body)),
        );
      default:
        throw new Error(`The sandboxes have no answer for ${call}`);
    }
  }

  #exec(box: Box, script: string): Response {
    const copy = /^cp -a \.\.\/([^/]+)\/\. \.$/.exec(script);

    if (copy) {
      const source = this.all.get(copy[1] ?? '');

      if (!source || source.state === 'deleted') return Response.json({ exitCode: 1, stdout: '' });
      for (const [path, text] of source.files) box.files.set(path, text);

      return Response.json({ exitCode: 0, stdout: '' });
    }

    const [, from = '', to = ''] = /^mv -f '([^']+)' '([^']+)'$/.exec(script) ?? [];
    const text = box.files.get(from);
    if (text === undefined) throw new Error(`The sandboxes can't run: ${script}`);
    box.files.delete(from);
    box.files.set(to, text);

    return Response.json({ exitCode: 0, stdout: '' });
  }

  #begin(box: Box, { command: text, heard }: { command: string; heard?: boolean }): Response {
    const intent = Intent.parse(JSON.parse(text.slice(text.indexOf("'") + 1, -1).replaceAll(`'\\''`, "'")));
    const [, number, ms, exitCode] = WORK.exec(intent.command) ?? [];
    if (number === undefined) throw new Error(`Not a scripted command: ${intent.command}`);

    // The second of two with one ID ends at once.
    if (box.commands.has(intent.prefix)) return Response.json({});
    const command: Command = {
      number: Number(number),
      ms: Number(ms),
      exitCode: Number(exitCode),
      identity: intent.identity,
      startedAt: box.clock(),
      timeoutMs: (intent.timeoutSeconds ?? Infinity) * 1000,
      cancelledAt: box.files.has(`${intent.prefix}.cancel`) ? box.clock() : undefined,
      heard: [],
    };
    box.commands.set(intent.prefix, command);
    if (command.cancelledAt === undefined) this.begun.push({ number: command.number, box, command });

    if (!heard) {
      box.watch();

      return Response.json({});
    }

    const lines = new ReadableStream<Uint8Array>({
      start(controller) {
        command.heard.push(() => {
          try {
            controller.close();
          } catch {
            // Its reader has left.
          }
        });
      },
    });
    box.watch();

    return new Response(lines);
  }
}
