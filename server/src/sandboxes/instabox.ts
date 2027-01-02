// The API of InstaBox (instabox.sh), which runs each sandbox in a VM of its own, and pauses one with its programs. The
// rest is the same for every provider (cloud.ts).

import { Effect, Schedule } from 'effect';
import { z } from 'zod';

import { runAbortable, timeoutSignal, tryAsync } from '../lib/concurrency.ts';
import {
  ANSWER_MS,
  askUntilSaid,
  CALL_MS,
  type Cloud,
  CLOUD_POLICY,
  type CloneRequest,
  cloudProvider,
  idleSeconds,
  isExpired,
  type Machine,
  pollAfter,
  watch,
  within,
} from './cloud.ts';
import { announceCopy, cleanKeptContainers } from './copies.ts';
import { WorkspaceError } from './errors.ts';
import { type Method, query } from './guest.ts';
import type { ProviderKeys, SandboxApi, WorkspaceState } from './provider.ts';

const API = 'https://api.instabox.sh/v1';
const LOOK_MS = 250;

/**
 * How long one stays awake once nothing goes on in it and no lease of ours holds it: the least that a paid plan allows. The
 * free plan has 30 minutes, and refuses any other value.
 */
const PAUSE_SECONDS = 300;
/** What InstaBox allows. After the longest one, a sandbox that nobody uses pauses, also in an outage. */
const LEASE_SECONDS = { min: 30, max: 3600 };
/** The tunnel is opened again with another token once this is over. */
const TOKEN_SECONDS = 86_400;

/** No secret, login or key that the account's owner keeps at InstaBox may get into a sandbox. */
const NOTHING_OF_THE_OWNER = { secrets: [], envSecrets: [] };

const Problem = z.object({
  code: z.string(),
  reason: z.string().optional(),
  retryAfterSeconds: z.number().positive().optional().catch(undefined),
});

const Refused = z.object({ error: Problem });

const Box = z.object({
  id: z.string().regex(/^m_[a-z0-9]{20,40}$/),
  state: z.enum([
    'creating',
    'starting',
    'running',
    'stopping',
    'stopped',
    'suspending',
    'suspended',
    'resuming',
    'deleting',
    'deleted',
    'error',
  ]),
  desiredState: z.string(),
  /** Of what is being done to it now. */
  operationId: z.string().nullable(),
  runtime: z.object({ ready: z.boolean(), hostUnreachable: z.boolean().optional() }),
  lastError: Problem.nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
  vault: z.boolean(),
  createdAt: z.string(),
});

type Box = z.infer<typeof Box>;
const ASLEEP = ['suspending', 'suspended', 'stopping', 'stopped', 'error'];

const Boxes = z.object({ machines: z.array(Box), nextCursor: z.string().nullable() });

const Operation = z.object({
  id: z.string(),
  machineId: z.string(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed']),
  error: Problem.nullish(),
});

const Snapshot = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['pending', 'ready', 'failed']),
  createdAt: z.string(),
});

const Snapshots = z.object({ snapshots: z.array(Snapshot) });

const Token = z.object({
  host: z.string(),
  port: z.number(),
  token: z.string().min(1),
  hostKeyFingerprint: z.string(),
});
const Me = z.object({ org: z.object({ id: z.string(), tier: z.string() }) });

const Org = z.object({
  limits: z.object({ maxMachines: z.number(), maxRunning: z.number() }),
  usage: z.object({
    machines: z.number(),
    running: z.number(),
    starts: z
      .object({
        windows: z.array(z.object({ window: z.string(), included: z.number(), used: z.number() })),
        enforced: z.boolean().optional(),
        unlimited: z.boolean().optional(),
      })
      .optional(),
  }),
});

/** InstaBox's own word for why it didn't do something. */
class InstaBoxError extends WorkspaceError {
  readonly code: string | undefined;

  constructor(status: number, { code, reason, retryAfterSeconds }: Partial<z.infer<typeof Problem>>, wait?: number) {
    super(reasonFor(status, code, reason), status, (retryAfterSeconds ?? wait ?? RETRY_AFTER_SECONDS) * 1000);
    this.code = code;
  }
}

/** Whether something else is being done to a sandbox. That ends soon by itself, and what was asked for wasn't done. */
const isBusy = (error: unknown) => error instanceof InstaBoxError && error.code === 'operation_conflict';

/** How long to leave InstaBox alone when it has no room and doesn't say. */
const RETRY_AFTER_SECONDS = 5;
/** InstaBox did nothing, and asking again later may work. */
const NO_MACHINE = ['no_capacity', 'fork_unavailable', 'kernel_unavailable', 'template_unavailable'];
const TOO_MANY = ['quota_exceeded', 'concurrency_limit', 'queue_limit'];

/** Only an answer with a code of InstaBox's own says something. */
function reasonFor(status: number, code: string | undefined, reason = ''): WorkspaceError['reason'] {
  if (code === undefined) return 'unavailable';
  if (code === 'not_found') return 'expired';
  if (code === 'rate_limited') return 'no_starts';
  // After its longest run one rests for a while. One that was locked for abuse doesn't come back by waiting.
  if (code === 'machine_cooldown') return reason.startsWith('abuse_') ? 'refused' : 'no_starts';
  if (TOO_MANY.includes(code)) return 'too_many';
  if (NO_MACHINE.includes(code)) return 'no_machine';
  if (code === 'idempotency_conflict') return 'uncertain';
  if (status === 401 || status === 403) return 'configuration';
  if (status >= 500 || status === 408 || code === 'operation_conflict') return 'unavailable';

  return 'refused';
}

type InstaBoxKey = Pick<ProviderKeys, 'INSTABOX_API_KEY'>;

/** One call to InstaBox's API. What changes a sandbox needs a key (`once`), by which it is done once. */
export async function ask(
  env: InstaBoxKey,
  method: Method,
  path: string,
  signal: AbortSignal,
  { body, once, headers }: { body?: object; once?: string; headers?: Record<string, string> } = {},
): Promise<unknown> {
  if (!env.INSTABOX_API_KEY) throw new WorkspaceError('configuration');

  const response = await fetch(API + path, {
    method,
    headers: {
      'X-API-Key': env.INSTABOX_API_KEY,
      'Content-Type': 'application/json',
      ...(once && { 'Idempotency-Key': once }),
      ...headers,
    },
    body: body && JSON.stringify(body),
    signal,
  });

  const answer: unknown = await response.json().catch(() => undefined);

  if (response.ok) return answer;
  const wait = Number(response.headers.get('Retry-After')) || undefined;

  throw new InstaBoxError(response.status, Refused.safeParse(answer).data?.error ?? {}, wait);
}

export const pathOf = (sandboxId: string) => {
  if (!Box.shape.id.safeParse(sandboxId).success) throw new WorkspaceError('invalid_response');

  return `/machines/${sandboxId}`;
};

/** InstaBox names what one was until the change that was asked for begins, so what it should become counts then. */
function stateOf({ state, runtime, operationId, desiredState }: Box): WorkspaceState {
  if (state === 'deleting' || state === 'deleted' || desiredState === 'deleted') return 'deleted';
  if (operationId && desiredState !== 'running') return 'stopped';
  // It may be back in a moment, and it isn't asleep.
  if (runtime.hostUnreachable) throw new WorkspaceError('unavailable');
  if (state === 'running' && runtime.ready) return 'running';

  // One that failed starts again with its files.
  return operationId || !ASLEEP.includes(state) ? 'starting' : 'stopped';
}

const machineOf = (box: Box): Machine => ({
  id: box.id,
  state: stateOf(box),
  labels: box.metadata ?? {},
  createdAt: box.createdAt,
  isFallingAsleep: box.operationId !== null && stateOf(box) === 'stopped',
  ...(box.lastError?.code === 'disk_writes_lost' && { lost: { savedAt: undefined } }),
  // One whose first start failed has the files of the image, and can be started again.
  cameToNothing: false,
  mayHoldLogins: box.vault,
});

/** Asks for a change, and again with a new key for as long as something else is being done to the sandbox. */
const whenFree = <T>(change: (once: string) => Promise<T>, signal: AbortSignal) =>
  runAbortable(
    tryAsync(() => change(crypto.randomUUID())).pipe(
      Effect.retry({ while: isBusy, schedule: Schedule.spaced(LOOK_MS) }),
    ),
    signal,
  );

/** An operation that was taken up. One that failed at once throws. */
function begun(answer: unknown) {
  const operation = Operation.parse(answer);

  if (operation.state === 'failed') throw new InstaBoxError(0, operation.error ?? {});

  return operation;
}

/** Waits until an operation has ended, well or not. */
async function untilDone(env: InstaBoxKey, operationId: string, signal: AbortSignal) {
  const next = watch(
    async () => Operation.parse(await ask(env, 'GET', `/operations/${operationId}`, within(signal, ANSWER_MS))),
    signal,
  );

  return runAbortable(
    tryAsync(next).pipe(
      Effect.repeat({
        until: ({ state }) => state === 'succeeded' || state === 'failed',
        schedule: Schedule.spaced(LOOK_MS),
      }),
    ),
    signal,
  );
}

/** The saved images of this name, the newest first. Each has some letters of its own at the end. */
async function imagesOf(env: InstaBoxKey, name: string, signal: AbortSignal) {
  const { snapshots } = Snapshots.parse(await ask(env, 'GET', '/snapshots', signal));

  return snapshots
    .filter((one) => one.name.startsWith(`${name}-`) && /^[0-9a-f]{8}$/.test(one.name.slice(name.length + 1)))
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Org ID by API key: an account's org ID does not change, while its tier is still read fresh on `make`. */
const orgIds = new Map<string, string>();

/** Which plan it is, and how long one that nobody holds may stay awake in it. */
async function planOf(env: InstaBoxKey, signal: AbortSignal) {
  const { org } = Me.parse(await ask(env, 'GET', '/me', signal));
  if (env.INSTABOX_API_KEY) orgIds.set(env.INSTABOX_API_KEY, org.id);

  return { ...org, pause: org.tier === 'free' ? {} : { autoSuspendAfterSeconds: PAUSE_SECONDS } };
}

/**
 * Asks for a machine with InstaBox's own image, on which ours is built (server/scripts/snapshot.ts). It deletes itself
 * once a build can't be going on any more.
 */
export async function makeBuilder(
  env: InstaBoxKey,
  labels: Record<string, string>,
  seconds: number,
  once: string,
  signal: AbortSignal,
) {
  const body = {
    templateId: 'agent-browser',
    metadata: labels,
    vault: false,
    ...NOTHING_OF_THE_OWNER,
    deleteAfterSeconds: seconds,
    failFast: true,
  };

  return begun(await ask(env, 'POST', '/machines', signal, { body, once })).machineId;
}

/** Saves a machine as the image of this name, and deletes the earlier ones. What was made from those doesn't need them. */
export async function save(env: InstaBoxKey, sandboxId: string, name: string, signal: AbortSignal) {
  const post = (what: string, body: object) =>
    ask(env, 'POST', `${pathOf(sandboxId)}/${what}`, signal, { body, once: crypto.randomUUID() });

  // Of one that has shut down, all files are whole.
  const stop = await untilDone(env, begun(await post('stop', {})).id, signal);

  if (stop.state === 'failed') throw new WorkspaceError('unavailable');
  const fullName = `${name}-${crypto.randomUUID().slice(0, 8)}`;
  const { id } = Snapshot.parse(await post('snapshots', { name: fullName }));

  const next = watch(
    async () => Snapshot.parse(await ask(env, 'GET', `/snapshots/${id}`, within(signal, ANSWER_MS))),
    signal,
  );

  const saved = await pollAfter(LOOK_MS, next, ({ status }) => status !== 'pending', signal);

  if (saved.status === 'failed') throw new WorkspaceError('unavailable');

  for (const old of await imagesOf(env, name, signal)) {
    if (old.id === id) continue;
    const headers = { 'X-Confirm-Delete': old.id };
    await ask(env, 'DELETE', `/snapshots/${old.id}`, signal, { once: crypto.randomUUID(), headers });
  }
}

/** The rest of a limit, which InstaBox writes as 0 where there is none. */
const free = (most: number, used: number) => (most === 0 ? Infinity : most - used);

/**
 * Copies a sandbox that runs, with its files as they are at this moment. The copy boots anew. It is made on the machine of
 * its parent if there is room, which takes seconds, and else on another one.
 */
async function clone(
  env: ProviderKeys,
  { from, labels, parent, heard, checkRoom, serialize }: CloneRequest,
  signal: AbortSignal,
) {
  await checkRoom();
  const body = { elsewhere: 'allow', metadata: labels, ...NOTHING_OF_THE_OWNER };
  let once = crypto.randomUUID();
  // What Docker starts in the copy must see that it is one from the first moment on.
  const done = await announceCopy(from, parent);

  try {
    // Only room check + fork creation are serialized so each sees remaining slots; waiting for the fork runs in parallel.
    const operation = await serialize(async () => {
      await checkRoom();

      return askUntilSaid(async () => {
        try {
          return begun(await ask(env, 'POST', `${pathOf(from)}/fork`, timeoutSignal(CALL_MS), { body, once }));
        } catch (error) {
          // InstaBox gives the same answer to the same key for days.
          if (isBusy(error)) once = crypto.randomUUID();
          throw error;
        }
      }, heard);
    });

    // By then it has the files. Whether it runs is seen later.
    await untilDone(env, operation.id, signal).catch(() => undefined);

    return {
      id: operation.machineId,
      settle: (copy: SandboxApi, records: string) => cleanKeptContainers(copy, records),
    };
  } finally {
    // If this fails, the note is too old to mean anything a few minutes later.
    await done().catch(() => undefined);
  }
}

const boxAt = (env: InstaBoxKey, sandboxId: string, signal: AbortSignal) => ask(env, 'GET', pathOf(sandboxId), signal);

export const instaboxApi: Cloud = {
  name: 'instabox',
  // One that is paused keeps its programs, so one whose server is gone may pause in the middle of a run.
  policy: { ...CLOUD_POLICY, activeFloorIdle: false, copyLacks: ['/tmp'] },
  look: async (env, sandboxId, signal) => machineOf(Box.parse(await boxAt(env, sandboxId, signal))),
  async list(env, label, value, signal) {
    const boxes: Box[] = [];

    for (let cursor: string | null | undefined; cursor !== null;) {
      const search = query({ metadata: `${label}:${value}`, limit: '100', ...(cursor && { cursor }) });
      const { machines, nextCursor } = Boxes.parse(await ask(env, 'GET', `/machines?${search}`, signal));
      boxes.push(...machines);
      cursor = nextCursor;
    }

    return boxes.map(machineOf);
  },
  async make(env, { labels }, once, signal) {
    if (!env.INSTABOX_SNAPSHOT) throw new WorkspaceError('configuration');
    const [images, { pause }] = await Promise.all([imagesOf(env, env.INSTABOX_SNAPSHOT, signal), planOf(env, signal)]);
    const image = images.find(({ status }) => status === 'ready');

    if (!image) throw new WorkspaceError('configuration');
    const body = {
      snapshotId: image.id,
      metadata: labels,
      vault: false,
      ...NOTHING_OF_THE_OWNER,
      ...pause,
      failFast: true,
    };

    // The image may be another one by the next try, and a key is good for one request alone.
    for (let key = `${once}-${image.id}`; ;) {
      const { machineId } = begun(
        await ask(env, 'POST', '/machines', signal, { body, once: key }).catch((error) => {
          // The image was replaced a moment ago, and the next try takes the new one.
          throw isExpired(error) ? new WorkspaceError('unavailable') : error;
        }),
      );

      try {
        await boxAt(env, machineId, signal);

        return machineId;
      } catch (error) {
        if (!isExpired(error)) throw error;
        // An earlier try made it, and it is deleted since. InstaBox remembers the key for days all the same.
        key = `${once}-${machineId}`;
      }
    }
  },
  async renew(env, sandboxId, ttlSeconds, signal) {
    const wanted = Math.round(ttlSeconds) - PAUSE_SECONDS;
    const lease = Math.min(Math.max(wanted, LEASE_SECONDS.min), LEASE_SECONDS.max);
    const path = `${pathOf(sandboxId)}/activity-leases/cloud-swe`;

    await ask(env, 'PUT', path, signal, { body: { ttlSeconds: lease } }).catch((error) => {
      // One that still starts gets it as its tunnel opens, and one that sleeps as it wakes.
      if (!(error instanceof InstaBoxError && error.code === 'machine_not_running')) throw error;
    });
  },
  async wake(env, sandboxId, _ttlSeconds, signal) {
    try {
      const once = crypto.randomUUID();
      begun(await ask(env, 'POST', `${pathOf(sandboxId)}/start`, signal, { body: { vault: false }, once }));
    } catch (error) {
      if (isBusy(error)) return 'falls asleep';
      throw error;
    }

    return undefined;
  },
  async sleep(env, sandboxId, signal) {
    // The start of one that is ready goes on for a second or two.
    await whenFree((once) => ask(env, 'POST', `${pathOf(sandboxId)}/suspend`, signal, { body: {}, once }), signal);
  },
  async erase(env, sandboxId, signal) {
    const headers = { 'X-Confirm-Delete': sandboxId };
    await whenFree((once) => ask(env, 'DELETE', pathOf(sandboxId), signal, { once, headers }), signal);
  },
  // The image lets the tunnels' key in. A sandbox has no address of its own: InstaBox's SSH server passes the connection on
  // to the one in the sandbox, for whoever has a token.
  async login(env, sandboxId, _sshKey, signal) {
    // `background`: the tunnel neither wakes a sandbox nor keeps it awake.
    const body = { name: 'cloud-swe', ttlSeconds: TOKEN_SECONDS, background: true };
    // One that has just got up stays so for as long as after any other use, in parallel with fetching the token.
    const [, raw] = await Promise.all([
      instaboxApi.renew(env, sandboxId, idleSeconds(env), signal),
      ask(env, 'POST', `${pathOf(sandboxId)}/ssh-tokens`, signal, { body }),
    ]);
    const { host, port, token, hostKeyFingerprint: fingerprint } = Token.parse(raw);

    return { address: '127.0.0.1:22', gateway: { address: `${host}:${port}`, token, fingerprint } };
  },
  clone,
  async left(env, signal) {
    const id = (env.INSTABOX_API_KEY && orgIds.get(env.INSTABOX_API_KEY)) || (await planOf(env, signal)).id;
    const { limits, usage } = Org.parse(await ask(env, 'GET', `/orgs/${encodeURIComponent(id)}`, signal));
    const { starts } = usage;
    const isCounted = starts && starts.enforced !== false && !starts.unlimited;
    // As at Boat without the minute, and without starts that cost extra.
    const windows = isCounted ? starts.windows.filter(({ window }) => window !== 'minute') : [];

    return {
      creates: Math.min(...windows.map(({ included, used }) => included - used), Infinity),
      // Only the minute limits these.
      wakes: Infinity,
      sandboxes: Math.min(free(limits.maxMachines, usage.machines), free(limits.maxRunning, usage.running)),
    };
  },
};

export const instabox = cloudProvider(instaboxApi);
