import { Buffer } from 'node:buffer';
import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import type { Intercept, SandboxRequest } from './lifecycle-rig.ts';
import { sandboxFetch, sandboxRun } from './sandbox-reader.ts';

const URL_OF_IT = 'https://sandbox-server.test:7070';

type Box = { state: 'starting' | 'running' | 'stopped'; installationId: string; headers: string };

const Json = z.record(z.string(), z.unknown());

/** What the double's `heard` command answer looks like at the sandbox server: a first line, and the end when it ends. */
function startedThen(ended: Response): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode('{"started":true}\n'));
      await ended.text().catch(() => undefined);
      controller.close();
    },
  });

  return new Response(body);
}

/** A call inside a sandbox, done by the Docker double's workspace of the same ID. */
export async function inside(
  id: string,
  route: string,
  { method, search, body, bytes }: SandboxRequest,
): Promise<Response> {
  const query = new URLSearchParams(search);
  const post = (to: string, value: object) =>
    sandboxFetch(id, to, { method: 'POST', body: JSON.stringify(value) }).then(async (response) =>
      response.ok ? Response.json({}) : response,
    );

  switch (`${method} ${route}`) {
    case 'GET file': {
      const response = await sandboxFetch(id, `/bytes${search}`);
      const bytes = await response.arrayBuffer();

      return new Response(bytes, {
        status: response.status,
        headers: { 'Content-Length': String(bytes.byteLength) },
      });
    }
    case 'PUT file':
      return post('/file', { path: query.get('path'), content: Buffer.from(bytes).toString('base64'), base64: true });
    case 'POST directory':
      return post('/directory', JSON.parse(body));
    case 'POST commands':
      return startedThen(
        await sandboxFetch(id, '/commands', {
          method: 'POST',
          body: JSON.stringify({ ...Json.parse(JSON.parse(body)), heard: true }),
        }),
      );
    case 'POST exec':
      return sandboxFetch(id, '/exec', { method: 'POST', body });
    default:
      return sandboxFetch(id, `/${route}${search}`);
  }
}

/**
 * A double of our own sandbox server (sandbox-host/) for the calls the app server makes about a sandbox: what runs in one
 * runs in the Docker double. `room` is how many may be awake, which the real one decides by its memory.
 */
export function vmDouble() {
  const boxes = new Map<string, Box>();
  const falling = new Set<string>();
  const deleted = new Set<string>();
  const refuse = (status: number, error: string) => Response.json({ error }, { status });
  const awake = () => [...boxes.values()].filter(({ state }) => state !== 'stopped').length;

  const double = {
    settings: { WORKSPACE_BACKEND: 'vm', SANDBOX_HOST_URL: URL_OF_IT, SANDBOX_HOST_TOKEN: 'test' },
    boxes,
    room: Infinity,
    /** The one kind of call that fails, such as `headers`. */
    failing: '',
    /** Whether the server is restarting: nobody answers but what is in front of it. */
    away: false,
    /** Whether an ask to wake a sandbox gets no answer at all. */
    stuck: false,
    /** The one sandbox that can't be woken. */
    broken: '',
    /** How many of the next looks at a sandbox get no useful answer. */
    unseen: 0,
    /** The commands started in the sandboxes. */
    commands: [] as string[],
    /** Whether a new sandbox still starts when its create is answered: until `boot`. */
    boots: false,
    /** How long a sleeping one takes to wake. */
    wakeMs: 0,
    /** How long one takes to fall asleep when asked. Until then it reads `running`, and refuses calls. */
    sleepMs: 0,
    /** How many of the next sandboxes are deleted as soon as they were made. */
    fleeting: 0,
    /** The asks for room, by sandbox, in the order they came. */
    asked: [] as string[],
    /** Puts a sandbox to sleep, as the server does by itself. */
    sleep(id: string) {
      const box = boxes.get(id);

      if (box) box.state = 'stopped';
    },
    boot() {
      for (const box of boxes.values()) if (box.state === 'starting') box.state = 'running';
    },
    intercept: (async (request): Promise<Response | undefined> => {
      if (request.host !== new URL(URL_OF_IT).hostname) return undefined;
      if (double.away) return new Response('from a proxy', { status: 502 });
      const { method, path, body } = request;
      const [, , , id = '', route = ''] = path.split('/');

      if (!id) {
        const wanted = new URLSearchParams(request.search).get('installationId');

        if (!wanted) return refuse(400, 'invalid');

        return Response.json(
          [...boxes].flatMap(([sandboxId, { installationId }]) =>
            installationId === wanted ? [{ sandboxId, installationId, startedAt: 0 }] : [],
          ),
        );
      }

      const box = boxes.get(id);
      const state = () => Response.json({ state: boxes.get(id)?.state });

      if (method === 'PUT' && !route) {
        if (box) return state();
        if (deleted.has(id)) return refuse(410, 'deleted');
        double.asked.push(id);

        if (awake() >= double.room) return refuse(503, 'no_memory');
        await sandboxFetch(id, '', { method: 'PUT', body: '{}' });
        const first: Box['state'] = double.boots ? 'starting' : 'running';
        boxes.set(id, {
          state: first,
          installationId: String(Json.parse(JSON.parse(body)).installationId),
          headers: '',
        });

        const made = state();

        if (double.fleeting > 0) {
          double.fleeting--;
          boxes.delete(id);
          deleted.add(id);
        }

        return made;
      }

      if (!box) return deleted.has(id) ? refuse(410, 'deleted') : refuse(404, 'not_found');

      if (method === 'DELETE') {
        boxes.delete(id);
        deleted.add(id);
        await sandboxFetch(id, '', { method: 'DELETE' });

        return Response.json({});
      }

      if (route && route === double.failing) return refuse(500, 'failed');

      if (method === 'GET' && !route && double.unseen > 0) {
        double.unseen--;

        return refuse(500, 'failed');
      }

      if (route === 'commands') double.commands.push(body);

      if (route === 'headers') {
        box.headers = body;

        return Response.json({});
      }

      if (route === 'resume' && box.state === 'stopped') {
        double.asked.push(id);

        if (double.stuck) return new Promise(() => undefined);
        if (awake() >= double.room) return refuse(503, 'no_memory');
        await delay(double.wakeMs);
        if (id === double.broken) return refuse(500, 'failed');
        box.state = 'running';
      }

      if (!route || route === 'resume') return state();

      if (box.state !== 'running' || falling.has(id)) return refuse(409, 'not_running');

      if (route === 'pause') {
        falling.add(id);
        await delay(double.sleepMs);
        falling.delete(id);
        box.state = 'stopped';

        return state();
      }

      if (route === 'copies') {
        const copy = Json.parse(JSON.parse(body));
        const to = String(copy.id);
        const made = boxes.get(to);

        if (made) return Response.json({ state: made.state });
        if (deleted.has(to)) return refuse(410, 'deleted');
        double.asked.push(to);

        if (awake() >= double.room) return refuse(503, 'no_memory');
        await sandboxFetch(to, '', { method: 'PUT', body: '{}' });
        boxes.set(to, { state: 'running', installationId: String(copy.installationId), headers: '' });
        const { code, output } = await sandboxRun(to, `cp -a ../${id}/. .`);

        return code === 0 ? Response.json({ state: 'running' }) : refuse(500, output);
      }

      return route === 'renew' ? state() : inside(id, route, request);
    }) satisfies Intercept,
    async [Symbol.asyncDispose]() {
      await Promise.all([...boxes.keys()].map((id) => sandboxFetch(id, '', { method: 'DELETE' })));
    },
  };

  return double;
}
