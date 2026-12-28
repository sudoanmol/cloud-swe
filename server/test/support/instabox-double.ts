import { z } from 'zod';

import type { Intercept } from './lifecycle-rig.ts';
import { sandboxFetch, sandboxRun } from './sandbox-reader.ts';
import { tunnelDouble } from './tunnel-double.ts';

type Box = {
  id: string;
  /** The Docker double's sandbox that does what is asked of this one. */
  workspaceId: string;
  state: 'starting' | 'running' | 'suspending' | 'suspended' | 'deleted' | 'error';
  metadata: Record<string, string>;
  vault: boolean;
  lastError?: { code: string };
  createdAt: string;
  /** Whether its first start goes on, for one more look. */
  isNew: boolean;
  /** How long the last lease holds it awake. */
  lease?: number;
  tokens: string[];
};

const Labels = z.record(z.string(), z.string());
const Create = z.looseObject({ snapshotId: z.string(), metadata: Labels, vault: z.boolean() });
const Fork = z.looseObject({ metadata: Labels });
const Lease = z.object({ ttlSeconds: z.number().min(30).max(3600) });
const Token = z.strictObject({ name: z.string(), ttlSeconds: z.number(), background: z.literal(true) });
const GATEWAY = { address: 'ssh.instabox.test:2222', fingerprint: 'SHA256:of-the-gateway' };

/**
 * A double of InstaBox's API, for the calls this server makes to it, and of the service that holds the tunnels
 * (tunnel-double.ts).
 */
export function instaboxDouble() {
  const boxes = new Map<string, Box>();
  /** What each key was used for, and answered with. InstaBox knows it for days, whatever became of the sandbox. */
  const known = new Map<string, { asked: string; status: number; answer: string }>();

  const { tunnels, commands, tunnel } = tunnelDouble({
    workspaceOf: (id) => boxes.get(id)?.workspaceId,
    isAwake: (id) => boxes.get(id)?.state === 'running',
    letsIn(id, { address, hostKey, gateway }) {
      const isRight = gateway?.address === GATEWAY.address && gateway.fingerprint === GATEWAY.fingerprint;

      return address === '127.0.0.1:22' && !hostKey && isRight && !!boxes.get(id)?.tokens.includes(gateway.token);
    },
    connectMs: () => 0,
  });

  const refuse = (status: number, code: string, more: object = {}) =>
    Response.json({ error: { code, message: 'In words', requestId: 'req_1', ...more } }, { status });

  const shown = ({ id, state, metadata, vault, lastError, createdAt, isNew }: Box) => ({
    id,
    state: isNew ? 'stopped' : state,
    desiredState: state === 'running' ? 'running' : 'suspended',
    operationId: isNew || state === 'suspending' ? `op_${id}` : null,
    metadata,
    vault,
    lastError,
    createdAt,
    runtime: { ready: state === 'running' && !isNew },
  });

  const begun = ({ id }: Box, state = 'queued') =>
    Response.json({ id: `op_${id}`, machineId: id, state, error: null }, { status: 202 });

  /** Makes one with the files of another one, if that is given. */
  async function add(metadata: Record<string, string>, vault: boolean, from?: Box) {
    const workspaceId = metadata['cloud-swe-workspace'] ?? '';
    // One whose ID was used before gets another one.
    const id = `m_${workspaceId.replaceAll('-', '').slice(0, 24)}${boxes.size}`;
    const createdAt = new Date().toISOString();
    const state = double.fails ? 'error' : 'running';
    const box: Box = { id, workspaceId, metadata, vault, createdAt, state, isNew: true, tokens: [] };
    await sandboxFetch(workspaceId, '', { method: 'PUT', body: '{}' });

    if (from) {
      await sandboxRun(from.workspaceId, `mkdir /tmp/${id} && cp -a . /tmp/${id}`);
      await sandboxRun(workspaceId, `cp -a /tmp/${id}/. .`);
    }

    boxes.set(id, box);
    double.starts.included--;

    return box;
  }

  async function change(box: Box | undefined, what: string, body: string): Promise<Response> {
    if (!box) {
      if (double.refuses) return refuse(double.refuses.status, double.refuses.code, { retryAfterSeconds: 0.05 });
      const wanted = Create.parse(JSON.parse(body));
      if (double.tier === 'free' && 'autoSuspendAfterSeconds' in wanted) return refuse(403, 'spec_not_allowed');

      return begun(await add(wanted.metadata, wanted.vault || double.keepsVault));
    }

    switch (what) {
      case 'fork':
        if (double.refusesFork) return refuse(409, 'fork_unavailable', { reason: 'source_host_full' });
        if (box.state !== 'running') return refuse(409, 'fork_unavailable');

        return begun(await add({ ...box.metadata, ...Fork.parse(JSON.parse(body)).metadata }, box.vault, box));
      case 'start':
        if (box.state === 'suspending') return refuse(409, 'operation_conflict', { operationId: 'op_1' });
        if (double.refuses) return refuse(double.refuses.status, double.refuses.code, { retryAfterSeconds: 0.05 });
        box.state = 'running';

        return begun(box);
      case 'suspend':
        box.state = 'suspended';

        return begun(box);
      case 'delete':
        if (box.isNew) {
          box.isNew = false;

          return refuse(409, 'operation_conflict', { operationId: `op_${box.id}` });
        }

        box.state = 'deleted';
        await sandboxFetch(box.workspaceId, '', { method: 'DELETE' });

        return begun(box);
      default:
        return refuse(404, 'not_found');
    }
  }

  const double = {
    settings: {
      WORKSPACE_BACKEND: 'instabox',
      INSTABOX_API_KEY: 'instabox-test-key',
      TUNNELS_SOCKET: '/run/tunnels.test',
    },
    boxes,
    tunnels,
    commands,
    tier: 'pro',
    /** What the plan allows: how many there may be, and be awake, where 0 is no limit, and new ones today. */
    limits: { maxMachines: 0, maxRunning: 25 },
    starts: { included: 100 },
    /** The saved images, the oldest first. */
    images: [{ id: 'sn_new', name: 'cloud-swe-0a1b2c3d', status: 'ready', createdAt: '2026-12-20T00:00:00Z' }],
    /** What every new one, and every wake, is refused with. */
    refuses: undefined as { status: number; code: string } | undefined,
    refusesFork: false,
    /** Whether a new one gets secrets of the account although it was asked not to. */
    keepsVault: false,
    /** Whether what starts fails. */
    fails: false,
    /** Whether the answer to the next change gets lost, after it was made. */
    loses: false,
    /** What was asked for that changes something: the call, its key and its body. */
    changes: [] as { call: string; once: string | null; body: unknown }[],
    /** The sandbox of a chat, by its workspace ID. */
    of: (workspaceId: string) =>
      [...boxes.values()].find((box) => box.workspaceId === workspaceId && box.state !== 'deleted'),
    /** Pauses one, or only begins to. */
    sleep(workspaceId: string, state: 'suspending' | 'suspended' = 'suspended') {
      const box = double.of(workspaceId);

      if (box) Object.assign(box, { state, isNew: false });
    },
    intercept: (async (request): Promise<Response | undefined> => {
      if (request.host === 'tunnels') return tunnel(request);
      if (request.host !== 'api.instabox.sh') return undefined;
      if (request.headers.get('x-api-key') !== 'instabox-test-key') return refuse(401, 'unauthenticated');
      const { method, body } = request;
      const [, , what, id = '', action = '', lease] = request.path.split('/');

      if (what === 'me') return Response.json({ org: { id: 'org_1', tier: double.tier } });
      if (what === 'snapshots') return Response.json({ snapshots: double.images });
      if (what === 'operations') return Response.json({ id, machineId: id.slice(3), state: 'succeeded', error: null });

      if (what === 'orgs') {
        const machines = [...boxes.values()].filter(({ state }) => state !== 'deleted');
        const running = machines.filter(({ state }) => state === 'running').length;
        const day = { window: 'day', included: double.starts.included, used: 0 };
        const starts = { enforced: true, windows: [{ window: 'minute', included: 5, used: 5 }, day] };

        return Response.json({ limits: double.limits, usage: { machines: machines.length, running, starts } });
      }

      if (!id && method === 'GET') {
        const search = new URLSearchParams(request.search);
        const [name = '', value] = (search.get('metadata') ?? '').split(':');
        const found = [...boxes.values()].filter(
          ({ metadata, state }) => metadata[name] === value && state !== 'deleted',
        );
        const at = Number(search.get('cursor') ?? 0);
        // One each, so that every list has pages.
        const nextCursor = at + 1 < found.length ? String(at + 1) : null;

        return Response.json({ machines: found.slice(at, at + 1).map(shown), nextCursor });
      }

      const box = boxes.get(id);

      if (id && (!box || box.state === 'deleted')) return refuse(404, 'not_found');

      if (box && method === 'GET') {
        const answer = Response.json(shown(box));
        box.isNew = false;

        return answer;
      }

      if (box && action === 'activity-leases') {
        if (box.state !== 'running' || box.isNew) return refuse(409, 'machine_not_running');
        box.lease = Lease.parse(JSON.parse(body)).ttlSeconds;

        return Response.json({ id: lease });
      }

      if (box && action === 'ssh-tokens') {
        Token.parse(JSON.parse(body));
        const token = `ibt_${crypto.randomUUID()}`;
        box.tokens.push(token);
        const [host, port] = GATEWAY.address.split(':');

        return Response.json({ host, port: Number(port), token, hostKeyFingerprint: GATEWAY.fingerprint });
      }

      const once = request.headers.get('idempotency-key');
      if (!once) return refuse(400, 'bad_request');
      if (method === 'DELETE' && request.headers.get('x-confirm-delete') !== id) return refuse(400, 'bad_request');
      const call = method === 'DELETE' ? 'delete' : action || 'create';
      double.changes.push({ call, once, body: body && JSON.parse(body) });
      const asked = `${method} ${request.path} ${body}`;
      const earlier = known.get(once);

      if (earlier)
        return earlier.asked === asked
          ? new Response(earlier.answer, { status: earlier.status })
          : refuse(409, 'idempotency_conflict');

      const answer = await change(box, call, body);
      // One that is refused at once for want of a machine keeps no key.
      if (answer.status !== 503) known.set(once, { asked, status: answer.status, answer: await answer.clone().text() });
      if (!double.loses) return answer;
      double.loses = false;

      return new Response('from a proxy', { status: 502 });
    }) satisfies Intercept,
    async [Symbol.asyncDispose]() {
      await Promise.all(
        [...boxes.values()].map(({ workspaceId }) => sandboxFetch(workspaceId, '', { method: 'DELETE' })),
      );
    },
  };

  return double;
}
