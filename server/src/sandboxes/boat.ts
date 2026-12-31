// The API of Boat (boat.dev), which runs each sandbox in a VM of its own. It makes, wakes, saves and stops one. The rest is
// the same for every provider (cloud.ts).

import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { json } from 'node:stream/consumers';

import { Effect, Schedule } from 'effect';
import { z } from 'zod';

import { runAbortable, timeoutSignal, tryAsync, untilAborted } from '../lib/concurrency.ts';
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
  RESERVED_STARTS,
  type Wanted,
  watch,
  within,
} from './cloud.ts';
import { cleanRemadeContainers, containersOf } from './copies.ts';
import { WorkspaceError } from './errors.ts';
import { type Method, query } from './guest.ts';
import type { CopyPrep, ProviderKeys, SandboxApi, WorkspaceState } from './provider.ts';

const API = 'https://boat.dev/api/v1';
const LOOK_MS = 250;
/** How long a save may still go on that is only waited for to delete it. Seen: up to 45 seconds. */
const DROP_MS = 2 * 60_000;
/**
 * What every start of a sandbox says. `noEnv` keeps the logins of the account's owner out. With `failFast` Boat answers at
 * once when it has no machine, instead of making the request wait in a line that this server knows nothing of.
 */
export const START = { noEnv: true, failFast: true };
const BoatId = z.string().regex(/^bx_[a-z0-9]{8}$/);

const Box = z.object({
  id: BoatId,
  state: z.string(),
  holdsCreatorLogins: z.boolean().optional(),
  sshEndpoint: z.string().nullish(),
  dataExpiredAt: z.string().nullish(),
  createdAt: z.string().nullish(),
  /** When its files were last saved. */
  snapshotCompletedAt: z.string().nullish(),
  labels: z.record(z.string(), z.string()).default({}),
});

type Box = z.infer<typeof Box>;

export const One = z.object({ sandbox: Box });
const SavedAs = z.object({ status: z.enum(['saving', 'ready', 'failed']), sourceSandboxId: z.string() });
const Names = z.object({ snapshots: z.array(z.object({ name: z.string() })) });
const Page = z.object({ sandboxes: z.array(Box), pageInfo: z.object({ nextCursor: z.string().nullable() }) });
const Login = z.object({
  hostKey: z.string().min(1),
  sshEndpoint: z.string().nullish(),
  machineIp: z.string().nullish(),
});
const Address = z.object({ address: z.ipv4() });
const Window = z.object({ remaining: z.number() }).nullish();

const Limits = z.object({
  activeSandboxes: z.number(),
  maxActiveSandboxes: z.number(),
  starts: z.object({ unlimited: z.boolean().optional(), hour: Window, day: Window }).nullish(),
});

const Refused = z.object({ code: z.string(), retryAfterSeconds: z.number().positive().optional().catch(undefined) });

/** Boat's own word for why it didn't do something. */
class BoatError extends WorkspaceError {
  readonly code: string | undefined;

  constructor(reason: WorkspaceError['reason'], status: number, code: string | undefined, retryAfterMs?: number) {
    super(reason, status, retryAfterMs);
    this.code = code;
  }
}

/** Boat did nothing, and asking again later may work. */
const NO_MACHINE = ['no_ready_machine', 'service_unavailable'];
const TOO_MANY = ['limit_reached', 'member_limit_reached', 'IP_RATE_LIMIT_EXCEEDED'];
/** Of the key of a create: an earlier try with it is still going on, or came to nothing less than two minutes ago. */
const KEY_KNOWN = ['idempotency_in_progress', 'idempotency_key_reused'];
/** Of a sandbox: what it is asked for ends by itself. */
const STILL_SAVES = ['sandbox_stopping', 'sandbox_securing'];
const STILL_STARTS = ['sandbox_starting', 'sandbox_not_ready', 'sandbox_restoring'];

/** Only an answer with a code of Boat's own says something. */
function reasonFor(status: number, code: string | undefined): WorkspaceError['reason'] {
  if (code === undefined) return 'unavailable';
  if (code === 'not_found' || code === 'snapshot_data_expired') return 'expired';
  if (code === 'rate_limited') return 'no_starts';
  if (TOO_MANY.includes(code)) return 'too_many';
  if (KEY_KNOWN.includes(code)) return 'uncertain';
  if (NO_MACHINE.includes(code)) return 'no_machine';
  if (status === 401 || code === 'snapshot_not_found') return 'configuration';

  if (status >= 500 || status === 408 || STILL_SAVES.includes(code) || STILL_STARTS.includes(code))
    return 'unavailable';

  return 'refused';
}

/** How long to leave Boat alone when it has no room and doesn't say. */
const RETRY_AFTER_SECONDS = 5;

type BoatKey = Pick<ProviderKeys, 'BOAT_API_KEY'>;

function keyOf({ BOAT_API_KEY }: BoatKey) {
  if (!BOAT_API_KEY) throw new WorkspaceError('configuration');

  return BOAT_API_KEY;
}

/** One call to Boat's API. */
export async function ask(
  env: BoatKey,
  method: Method | 'PATCH',
  path: string,
  signal: AbortSignal,
  body?: object,
  headers?: Record<string, string>,
): Promise<unknown> {
  const response = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${keyOf(env)}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body && JSON.stringify(body),
    signal,
  });

  const answer: unknown = await response.json().catch(() => undefined);

  if (response.ok) return answer;
  const { code, retryAfterSeconds } = Refused.safeParse(answer).data ?? {};
  const wait = Number(response.headers.get('Retry-After')) || retryAfterSeconds || RETRY_AFTER_SECONDS;

  throw new BoatError(reasonFor(response.status, code), response.status, code, wait * 1000);
}

export const pathOf = (sandboxId: string) => {
  if (!BoatId.safeParse(sandboxId).success) throw new WorkspaceError('invalid_response');

  return `/sandboxes/${sandboxId}`;
};

function stateOf({ state, dataExpiredAt }: Box): WorkspaceState {
  if (dataExpiredAt) return 'deleted';

  switch (state) {
    case 'ready':
    case 'idle':
    case 'running':
      return 'running';
    case 'init':
    case 'provisioning':
    case 'provisioned':
    case 'cloning':
      return 'starting';
    // One that failed starts again from its last save.
    case 'archiving':
    case 'archived':
    case 'error':
      return 'stopped';
    case 'cancelled':
      return 'deleted';
    default:
      throw new WorkspaceError('invalid_response');
  }
}

const machineOf = (box: Box): Machine => ({
  id: box.id,
  state: stateOf(box),
  labels: box.labels,
  createdAt: box.createdAt ?? undefined,
  isFallingAsleep: box.state === 'archiving',
  ...(box.state === 'error' && { lost: { savedAt: box.snapshotCompletedAt ?? undefined } }),
  cameToNothing: box.state === 'error' && !box.snapshotCompletedAt,
  ...(box.sshEndpoint && box.state !== 'provisioning' && { address: box.sshEndpoint }),
  // Boat puts the logins of whoever owns the account into a sandbox unless it is told not to.
  mayHoldLogins: box.holdsCreatorLogins !== false,
});

/** The address that Boat sees this server at, the only one it lets in. Asked for again when a tunnel can't be opened. */
let ownAddress: string | undefined;

/** Asked for over IPv4, as the sandboxes are reached: a server that has IPv6 too would else be told that address. */
async function askAddress(env: ProviderKeys, signal: AbortSignal) {
  const headers = { Authorization: `Bearer ${keyOf(env)}` };
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  https.get(`${API}/caller-address`, { family: 4, headers, signal }, resolve).on('error', reject);
  const response = await promise;

  if (response.statusCode !== 200) throw new WorkspaceError('unavailable', response.statusCode);
  ownAddress = Address.parse(await json(response)).address;

  return ownAddress;
}

/** What every new sandbox is asked for with. */
async function wantedOf(env: ProviderKeys, { labels }: Wanted, signal: AbortSignal) {
  if (!env.SANDBOX_IDLE_MINUTES) throw new WorkspaceError('configuration');
  const inboundAllow = [ownAddress ?? (await askAddress(env, signal))];

  return {
    type: 'default',
    ttlSeconds: idleSeconds(env),
    labels,
    network: { inbound: 'boat-only', inboundAllow },
    ...START,
    // Boat would keep the output and processes of what runs in it.
    monitoring: false,
  };
}

/**
 * Asks for a new sandbox. Asked again with the same key, Boat gives the one that it has made already,
 * and a new one once that is deleted.
 */
const make = async (env: ProviderKeys, path: string, once: string, wanted: object, signal: AbortSignal) =>
  One.parse(await ask(env, 'POST', path, signal, wanted, { 'Idempotency-Key': once })).sandbox;

/** A name of our own for a save that a copy is made from. The installation in it is this server's own. */
const copyNames = (installationId: string) => `cloud-swe-copy-${installationId}-`;

/** The names that a copy under way still needs. */
const namesInUse = new Set<string>();
const savePath = (name: string) => `/saved-snapshots/${name}`;

type PreparedSave = {
  name: string;
  key: string;
  ready: Promise<{ name: string; containers: Set<string> }>;
  refs: number;
  stop: AbortController;
};

/** In-flight or recently completed saves shared across parallel subagents in one turn, or started early while streaming. */
const activeSaves = new Map<string, PreparedSave>();

function startPreparedSave(
  env: BoatKey,
  from: string,
  installationId: string,
  parent: SandboxApi,
  key: string,
): PreparedSave {
  const name = copyNames(installationId) + crypto.randomUUID().slice(0, 8);
  const stop = new AbortController();
  namesInUse.add(name);

  const ready = (async () => {
    const before = await containersOf(parent);
    await save(env, from, name, stop.signal);
    // Again, for one that was made only while it went on. A parent that has just been woken has all of its own by now.
    const after = await containersOf(parent, before.at);

    return { name, containers: new Set([...before.names, ...after.names]) };
  })();

  const prepared: PreparedSave = { name, key, ready, refs: 1, stop };
  activeSaves.set(key, prepared);

  // Drop from activeSaves on failure so a later caller starts fresh, and prevent unhandled rejections from early saves.
  void ready.catch(() => {
    if (activeSaves.get(prepared.key) === prepared) activeSaves.delete(prepared.key);
  });

  return prepared;
}

function releaseSave(env: BoatKey, prepared: PreparedSave) {
  prepared.refs -= 1;
  if (prepared.refs > 0) return;
  if (activeSaves.get(prepared.key) === prepared) activeSaves.delete(prepared.key);
  prepared.stop.abort();
  // What was started from it doesn't need it any more. One that stays is deleted by the next sweep.
  void dropSave(env, prepared.name)
    .catch(() => undefined)
    .finally(() => namesInUse.delete(prepared.name));
}

/** Saves a sandbox, awake or not, under a name that new ones can start from. Resolves when that is done. What was written
 * before the call is in it. */
export async function save(env: BoatKey, sandboxId: string, name: string, signal: AbortSignal) {
  await ask(env, 'POST', '/saved-snapshots', within(signal, CALL_MS), { sandboxId, name });

  const next = watch(async () => {
    const answer = await ask(env, 'GET', savePath(name), within(signal, ANSWER_MS));

    return z.object({ snapshot: SavedAs }).parse(answer).snapshot;
  }, signal);

  // Until the save begins, the name may still stand for an earlier one.
  const saved = await pollAfter(
    LOOK_MS,
    next,
    ({ sourceSandboxId, status }) => sourceSandboxId === sandboxId && status !== 'saving',
    signal,
  );

  if (saved.status === 'failed') throw new WorkspaceError('unavailable');
}

/** Deletes a save. Boat refuses that until the save is done, also of one that nobody waits for any more. */
function dropSave(env: BoatKey, name: string) {
  const signal = timeoutSignal(DROP_MS);
  const removeSave = () =>
    ask(env, 'DELETE', savePath(name), within(signal, CALL_MS), undefined, { 'X-Ascii-Confirm-Delete': name });

  return runAbortable(
    tryAsync(removeSave).pipe(
      Effect.retry({
        while: (error) => error instanceof BoatError && error.code === 'save_in_progress',
        schedule: Schedule.spaced(LOOK_MS),
      }),
    ),
    signal,
  );
}

/**
 * Saves a sandbox under a name of its own, starts another one from that, and deletes the name again once every copy in
 * the same batch has started from it. The containers that may be in the save are for `settle`.
 */
async function clone(env: ProviderKeys, request: CloneRequest, signal: AbortSignal) {
  const { from, workspaceId, installationId, batch, heard, parent, checkRoom, serialize } = request;
  const key = batch ? `${from}:${batch}` : `${from}:${crypto.randomUUID()}`;
  let prepared = activeSaves.get(key);

  if (prepared) {
    prepared.refs += 1;
  } else {
    // Check room before spending time on a save when no start or sandbox slot is left.
    await checkRoom();
    prepared = activeSaves.get(key);

    if (prepared) {
      prepared.refs += 1;
    } else {
      prepared = startPreparedSave(env, from, installationId, parent, key);
    }
  }

  // Without `keepFiles` Boat removes what looks like a login of the agent's own, such as one in ~/.npmrc.
  const wantedPromise = wantedOf(env, request, signal).then((base) => ({ ...base, keepFiles: true }));
  void wantedPromise.catch(() => undefined);

  try {
    const [{ name, containers }, wanted] = await Promise.all([untilAborted(prepared.ready, signal), wantedPromise]);

    const { id } = await serialize(async () => {
      await checkRoom();
      // Distinct per copy even when several share one saved snapshot name.
      const once = `${name}-${workspaceId.slice(0, 8)}`;

      return askUntilSaid(
        () => make(env, '/sandboxes', once, { from: name, ...wanted }, timeoutSignal(CALL_MS)),
        heard,
      );
    });

    return {
      id,
      settle: (copy: SandboxApi, records: string) => cleanRemadeContainers(copy, records, containers),
    };
  } finally {
    releaseSave(env, prepared);
  }
}

/** Starts a save early while the model still streams `delegate_task`, using no start if the task is never run. */
function prepareCopy(env: ProviderKeys, from: string, installationId: string, parent: SandboxApi): CopyPrep {
  const tempKey = `${from}:prep:${crypto.randomUUID()}`;
  let prepared: PreparedSave | undefined;
  let boundBatch: string | undefined;
  let released = false;
  const gate = new AbortController();

  void boatApi
    .left(env, within(gate.signal, ANSWER_MS))
    .then((left) => {
      if (released || left.creates <= RESERVED_STARTS || left.sandboxes < 1) return;
      const key = boundBatch ? `${from}:${boundBatch}` : tempKey;
      if (boundBatch && activeSaves.has(key)) return;
      prepared = startPreparedSave(env, from, installationId, parent, key);
    })
    .catch(() => undefined);

  return {
    bind(batch) {
      if (released) return;
      boundBatch = batch;
      if (!prepared) return;
      const nextKey = `${from}:${batch}`;

      if (activeSaves.get(prepared.key) === prepared) {
        activeSaves.delete(prepared.key);
        prepared.key = nextKey;
        activeSaves.set(nextKey, prepared);
      }
    },
    release() {
      if (released) return;
      released = true;
      gate.abort();
      if (prepared) releaseSave(env, prepared);
    },
  };
}

const boxAt = (env: BoatKey, sandboxId: string, signal: AbortSignal) => ask(env, 'GET', pathOf(sandboxId), signal);

export const boatApi: Cloud = {
  name: 'boat',
  // One that sleeps loses its programs, so a run keeps its sandbox awake for as long as one that nobody uses stays so.
  policy: { ...CLOUD_POLICY, activeFloorIdle: true, copyLacks: ['/tmp', '~/.cache'] },
  look: async (env, sandboxId, signal) => machineOf(One.parse(await boxAt(env, sandboxId, signal)).sandbox),
  async list(env, label, value, signal) {
    const boxes: Box[] = [];

    for (let cursor: string | null | undefined; cursor !== null;) {
      const search = query({ label: `${label}=${value}`, limit: '200', ...(cursor && { cursor }) });
      const { sandboxes, pageInfo } = Page.parse(await ask(env, 'GET', `/sandboxes?${search}`, signal));
      boxes.push(...sandboxes);
      cursor = pageInfo.nextCursor;
    }

    return boxes.map(machineOf);
  },
  async make(env, wanted, once, signal) {
    if (!env.BOAT_SNAPSHOT) throw new WorkspaceError('configuration');
    const name = `cloud-swe-${wanted.workspaceId}`;
    const body = { from: env.BOAT_SNAPSHOT, name, ...(await wantedOf(env, wanted, signal)) };

    try {
      return (await make(env, '/sandboxes', once, body, signal)).id;
    } catch (error) {
      // It is the snapshot that is gone.
      throw isExpired(error) ? new WorkspaceError('configuration') : error;
    }
  },
  async renew(env, sandboxId, ttlSeconds, signal) {
    await ask(env, 'PATCH', pathOf(sandboxId), signal, { ttlSeconds });
  },
  async wake(env, sandboxId, ttlSeconds, signal) {
    try {
      // `keepFiles` as for a copy.
      await ask(env, 'POST', `${pathOf(sandboxId)}/resume`, signal, { ...START, keepFiles: true, ttlSeconds });
    } catch (error) {
      const code = (error instanceof BoatError && error.code) || '';

      if (STILL_SAVES.includes(code)) return 'falls asleep';
      // An earlier try did it, and only its answer was lost.
      if (code !== 'sandbox_resuming') throw error;
    }

    return undefined;
  },
  async sleep(env, sandboxId, signal) {
    await ask(env, 'POST', `${pathOf(sandboxId)}/stop`, signal, {});
  },
  async erase(env, sandboxId, signal) {
    await ask(env, 'DELETE', pathOf(sandboxId), signal, undefined, { 'X-Ascii-Confirm-Delete': sandboxId });
  },
  async login(env, sandboxId, sshKey, signal) {
    const answer = await ask(env, 'POST', `${pathOf(sandboxId)}/sshkey`, signal, { key: sshKey });
    const { hostKey, sshEndpoint, machineIp } = Login.parse(answer);
    const address = sshEndpoint ?? (machineIp && `${machineIp}:22`);

    if (!address) throw new WorkspaceError('invalid_response');

    return { address, hostKey };
  },
  async letIn(env, sandboxId, signal) {
    const inboundAllow = [await askAddress(env, signal)];
    await ask(env, 'PUT', `${pathOf(sandboxId)}/network`, signal, { inbound: 'boat-only', inboundAllow });
  },
  clone,
  prepareCopy,
  async tidy(env, installationId, signal) {
    const prefix = copyNames(installationId);
    const { snapshots } = Names.parse(
      await ask(env, 'GET', `/saved-snapshots?${query({ namePrefix: prefix })}`, signal),
    );

    const left = snapshots.filter(({ name }) => name.startsWith(prefix) && !namesInUse.has(name));
    const tries = await Promise.allSettled(left.map(({ name }) => dropSave(env, name)));
    const failed = tries.find((one) => one.status === 'rejected');

    if (failed) throw failed.reason;
  },
  async left(env, signal) {
    const { starts, activeSandboxes, maxActiveSandboxes } = Limits.parse(await ask(env, 'GET', '/limits', signal));
    // The minute isn't among them: it says nothing of the hour, and is over soon. Starts that cost extra don't count.
    const each = [starts?.hour?.remaining, starts?.day?.remaining].map((remaining) => remaining ?? Infinity);
    const free = starts?.unlimited ? Infinity : Math.min(...each);

    return { creates: free, wakes: free, sandboxes: maxActiveSandboxes - activeSandboxes };
  },
};

export const boat = cloudProvider(boatApi);
