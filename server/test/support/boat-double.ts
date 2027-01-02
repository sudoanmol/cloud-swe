import { EventEmitter } from 'node:events';
import https from 'node:https';
import { mock } from 'node:test';

import { z } from 'zod';

import type { Intercept } from './lifecycle-rig.ts';
import { sandboxFetch, sandboxRun } from './sandbox-reader.ts';
import { tunnelDouble } from './tunnel-double.ts';

type Box = {
  id: string;
  /** The Docker double's sandbox that does what is asked of this one. */
  workspaceId: string;
  state: 'provisioning' | 'provisioned' | 'ready' | 'archiving' | 'archived' | 'error' | 'cancelled';
  labels: Record<string, string>;
  /** Left out of the answer when undefined. */
  holdsCreatorLogins: boolean | undefined;
  /** The only addresses that can log in. */
  inboundAllow: string[];
  sshKey?: string;
  /** The last deadline that was asked for. */
  ttlSeconds?: number;
  createdAt: string;
  /** Whether Boat has saved its files. */
  isSaved?: boolean;
};

const Save = z.object({ sandboxId: z.string(), name: z.string() });

const Create = z.looseObject({
  from: z.string(),
  labels: z.record(z.string(), z.string()),
  network: z.looseObject({ inboundAllow: z.array(z.string()) }),
});

const Ttl = z.looseObject({ ttlSeconds: z.number() });
const Login = z.object({ key: z.string() });
const Network = z.looseObject({ inboundAllow: z.array(z.string()) });

/**
 * A double of Boat's API, for the calls this server makes to it, and of the service that holds the tunnels
 * (tunnel-double.ts).
 */
export function boatDouble() {
  const boxes = new Map<string, Box>();

  const { tunnels, commands, tunnel } = tunnelDouble({
    workspaceOf: (id) => boxes.get(id)?.workspaceId,
    isAwake: (id) => boxes.get(id)?.state === 'ready',
    letsIn(id, { hostKey }) {
      const box = boxes.get(id);

      return !!box?.sshKey && hostKey === `ssh-ed25519 of-${id}` && box.inboundAllow.includes(double.address);
    },
    connectMs: () => double.connectMs,
  });

  const made = new Map<string, { body: string; id: string }>();
  /** Until when Boat takes the key of a create that made nothing for one that still goes on. */
  const keys = new Map<string, number>();
  const refuse = (status: number, code: string, retryAfterSeconds?: number) =>
    Response.json({ code, error: code, retryAfterSeconds }, { status });

  const shown = ({ id, state, labels, holdsCreatorLogins, createdAt, isSaved }: Box) => ({
    id,
    state,
    labels,
    holdsCreatorLogins,
    sshEndpoint: state === 'provisioning' ? null : `203.0.113.7:${22_000 + [...boxes.keys()].indexOf(id)}`,
    createdAt,
    snapshotCompletedAt: isSaved ? new Date().toISOString() : null,
  });

  /** Saves under a name, with the ID of the sandbox that each is of. */
  const saves = new Map<string, string>();
  /** Where the files of one are, in the Docker double. */
  const saveAt = (name: string) => `/tmp/boat-${name}`;

  const named = async ({ method, body, search, headers }: Parameters<Intercept>[0], name: string) => {
    if (method === 'POST') {
      const wanted = Save.parse(JSON.parse(body));
      const box = boxes.get(wanted.sandboxId);
      if (!box) return refuse(404, 'not_found');
      double.saved.push(wanted.name);
      saves.set(wanted.name, box.id);
      const at = saveAt(wanted.name);
      await sandboxRun(box.workspaceId, `mkdir ${at} && cp -a . ${at}`);

      return Response.json({}, { status: 202 });
    }

    if (!name) {
      const prefix = new URLSearchParams(search).get('namePrefix') ?? '';

      return Response.json({
        snapshots: [...saves.keys()].flatMap((one) => (one.startsWith(prefix) ? { name: one } : [])),
      });
    }

    const sourceSandboxId = saves.get(name);

    if (!sourceSandboxId) return refuse(404, 'snapshot_not_found');
    if (method === 'GET') return Response.json({ snapshot: { status: double.saves, sourceSandboxId } });
    if (headers.get('x-ascii-confirm-delete') !== name) return refuse(409, 'delete_confirmation_required');
    if (double.saves === 'saving') return refuse(409, 'save_in_progress');
    saves.delete(name);

    return Response.json({});
  };

  /** Starts one, or says why not. */
  const start = (box: Box, body: string) => {
    if (box.state === 'archiving') return refuse(409, 'sandbox_stopping');

    const alone = double.refusesOne.get(box.workspaceId);
    if (alone) return refuse(alone.status, alone.code, double.retryAfter);

    if (double.refuses) return refuse(503, double.refuses, double.retryAfter);
    box.ttlSeconds = Ttl.parse(JSON.parse(body)).ttlSeconds;
    box.state = double.boots ? 'provisioning' : [true, box.workspaceId].includes(double.fails) ? 'error' : 'ready';
    box.holdsCreatorLogins = double.logins;
    double.left.hour--;
    double.left.day--;
    tunnels.delete(box.id);

    return Response.json({ sandbox: shown(box) }, { status: 202 });
  };

  const double = {
    settings: { WORKSPACE_BACKEND: 'boat', BOAT_API_KEY: 'boat-test-key', TUNNELS_SOCKET: '/run/tunnels.test' },
    boxes,
    names: saves,
    /** Every name that a sandbox was saved under. */
    saved: [] as string[],
    /** What becomes of a save. */
    saves: 'ready' as 'saving' | 'ready' | 'failed',
    /** The open tunnels, by sandbox. */
    tunnels,
    /** Where this server's requests come from, as Boat sees them. */
    address: '192.0.2.1',
    /** What Boat says of the logins of the account's owner, in a sandbox that starts. */
    logins: false as boolean | undefined,
    /** The code that every start is refused with. */
    refuses: '',
    /** The code that every login is refused with, once a sandbox is there. */
    refusesLogins: '',
    /** What it refuses only the sandboxes of these workspaces with. */
    refusesOne: new Map<string, { status: number; code: string }>(),
    /** Whether nothing gets an answer that says anything. */
    away: false,
    /** The seconds it then says to wait. */
    retryAfter: 0.05,
    /** What it says that the plan has left: starts in this hour and this day, and sandboxes awake at once. */
    left: { hour: 50, day: 150, sandboxes: 100 },
    /** Whether the answer to the next create gets lost, after it made a sandbox. */
    loses: false,
    /** Whether the next create makes two sandboxes, as when an old key was forgotten. */
    twice: false,
    /** Whether the next create makes nothing, and doesn't say so. */
    drops: false,
    /** How long the key of a create that made nothing stays taken. */
    keyMs: 120_000,
    /** Whether a start takes until `boot`. */
    boots: false,
    /** Whether what starts fails while Boat sets it up, or for which workspace only. */
    fails: false as boolean | string,
    /** How long it takes to connect to a sandbox, or to give up. */
    connectMs: 0,
    /** How many sandboxes a page of the list holds. */
    pageSize: 200,
    /** The starts that were asked for: the call, its key and its body. */
    starts: [] as { call: string; once: string | null; body: unknown }[],
    /** The commands that reached a sandbox. */
    commands,
    /** The sandbox of a chat, by its workspace ID. */
    of: (workspaceId: string) => [...boxes.values()].find((box) => box.workspaceId === workspaceId),
    /** Puts one to sleep, or only begins to: Boat saves it first. In `error` its machine is lost. */
    sleep(workspaceId: string, state: 'archiving' | 'archived' | 'error' = 'archived') {
      const box = double.of(workspaceId);

      if (box) Object.assign(box, { state, isSaved: true });
    },
    boot(state: 'provisioned' | 'ready' = 'ready') {
      for (const box of boxes.values()) if (box.state.startsWith('provision')) box.state = state;
    },
    intercept: (async (request): Promise<Response | undefined> => {
      if (request.host === 'tunnels') return tunnel(request);
      if (request.host !== 'boat.dev') return undefined;
      if (double.away) return new Response('from a proxy', { status: 502 });
      if (request.authorization !== 'Bearer boat-test-key') return refuse(401, 'unauthorized');
      const { method, body } = request;
      const [, , , what, id = '', action = ''] = request.path.split('/');

      if (what === 'saved-snapshots') return named(request, id);

      if (what === 'limits') {
        const { hour, day, sandboxes } = double.left;
        const active = [...boxes.values()].filter(({ state }) => !state.startsWith('archiv')).length;
        const starts = { unlimited: false, hour: { remaining: hour }, day: { remaining: day } };

        return Response.json({ canStart: true, activeSandboxes: active, maxActiveSandboxes: sandboxes, starts });
      }

      if (!id && method === 'GET') {
        const search = new URLSearchParams(request.search);
        const [name = '', value] = (search.get('label') ?? '').split('=');
        const found = [...boxes.values()].filter(({ labels }) => labels[name] === value);
        const from = Number(search.get('cursor') ?? 0);
        const end = from + double.pageSize;

        return Response.json({
          sandboxes: found.slice(from, end).map(shown),
          pageInfo: { hasMore: end < found.length, nextCursor: end < found.length ? String(end) : null },
        });
      }

      const box = boxes.get(id);

      if (id && !box) return refuse(404, 'not_found');

      if (!box) {
        const once = request.headers.get('idempotency-key');
        const wanted = Create.parse(JSON.parse(body));
        const earlier = made.get(once ?? '');
        double.starts.push({ call: 'create', once, body: wanted });

        const known = earlier && boxes.get(earlier.id);

        // Boat takes a key anew once its sandbox is deleted (seen 2026-12-25).
        if (known)
          return earlier.body === body
            ? Response.json({ sandbox: shown(known) }, { status: 202 })
            : refuse(409, 'idempotency_key_reused');

        if (once && (keys.get(once) ?? 0) > Date.now()) return refuse(409, 'idempotency_in_progress');

        const nothing = (answer: Response) => {
          if (once) keys.set(once, Date.now() + double.keyMs);

          return answer;
        };

        if (double.drops) {
          double.drops = false;

          return nothing(new Response('from a proxy', { status: 502 }));
        }

        const workspaceId = wanted.labels['cloud-swe-workspace'] ?? '';

        const fresh: Box = {
          id: `bx_${workspaceId.slice(0, 8)}`,
          workspaceId,
          state: 'archived',
          createdAt: new Date().toISOString(),
          labels: wanted.labels,
          holdsCreatorLogins: undefined,
          inboundAllow: wanted.network.inboundAllow,
        };

        const answer = start(fresh, body);

        if (!answer.ok) return nothing(answer);
        await sandboxFetch(workspaceId, '', { method: 'PUT', body: '{}' });
        if (saves.has(wanted.from)) await sandboxRun(workspaceId, `cp -a ${saveAt(wanted.from)}/. .`);
        boxes.set(fresh.id, fresh);
        const other = `bx_${workspaceId.slice(-8)}`;
        if (double.twice) boxes.set(other, { ...fresh, id: other });
        if (once) made.set(once, { body, id: fresh.id });

        if (!double.loses) return answer;
        double.loses = false;

        return new Response('from a proxy', { status: 502 });
      }

      switch (`${method} ${action}`) {
        case 'PATCH ':
          box.ttlSeconds = Ttl.parse(JSON.parse(body)).ttlSeconds;

          return Response.json({ sandbox: shown(box) });
        case 'GET ':
          return Response.json({ sandbox: shown(box) });
        case 'DELETE ':
          if (request.headers.get('x-ascii-confirm-delete') !== id) return refuse(409, 'delete_confirmation_required');
          boxes.delete(id);
          await sandboxFetch(box.workspaceId, '', { method: 'DELETE' });

          return Response.json({});
        case 'POST resume':
          double.starts.push({ call: 'resume', once: null, body: JSON.parse(body) });

          return start(box, body);
        case 'POST stop':
          Object.assign(box, { state: 'archived', isSaved: true });

          return Response.json({ sandbox: shown(box) }, { status: 202 });
        case 'PUT network':
          box.inboundAllow = Network.parse(JSON.parse(body)).inboundAllow;

          return Response.json({});
        case 'POST sshkey':
          if (double.refusesLogins) return refuse(429, double.refusesLogins, double.retryAfter);
          if (!box.inboundAllow.includes(double.address)) return refuse(403, 'inbound_not_allowed');
          box.sshKey = Login.parse(JSON.parse(body)).key;

          return Response.json({ hostKey: `ssh-ed25519 of-${id}`, sshEndpoint: shown(box).sshEndpoint });
        default:
          return refuse(404, 'no_such_route');
      }
    }) satisfies Intercept,
    async [Symbol.asyncDispose]() {
      asked.mock.restore();
      await Promise.all(
        [...boxes.values()].map(({ workspaceId }) => sandboxFetch(workspaceId, '', { method: 'DELETE' })),
      );
    },
  };

  // The one call that doesn't go through `fetch`, since it must go over IPv4.
  const asked = mock.method(
    https,
    'get',
    (url: string, { family }: https.RequestOptions, answer: (response: object) => void) => {
      const address = family === 4 && url === 'https://boat.dev/api/v1/caller-address' ? double.address : '2001:db8::1';
      answer(Object.assign(new Blob([JSON.stringify({ address })]).stream(), { statusCode: 200 }));

      return new EventEmitter();
    },
  );

  return double;
}
