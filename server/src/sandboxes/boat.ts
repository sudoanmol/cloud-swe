// The client of Boat (boat.dev), which runs each sandbox in a VM of its own, and of the tunnels to them
// (sandbox-host/host/tunnels.go). Boat's API makes, wakes and stops a sandbox. All that happens inside one goes through
// its tunnel, and so do the requests that get a secret header.

import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { json } from 'node:stream/consumers';

import { Effect, Schedule } from 'effect';
import { z } from 'zod';

import { oneAtATime, runAbortable, tryAsync, untilAborted } from '../lib/concurrency.ts';
import { logEvent } from '../lib/errors.ts';
import { containersOf, removeContainers, removeTraces } from './boat-copy.ts';
import { madeNothing, WorkspaceError } from './errors.ts';
import { checked, errorName, guestApi, type Method, query } from './guest.ts';
import type {
  CopyRequest,
  HostHeaders,
  ListedSandbox,
  Provider,
  ProviderKeys,
  SandboxApi,
  WorkspaceState,
} from './provider.ts';
import { boatIdleSeconds } from './settings.ts';

/** Where commands are recorded: Boat gives a sandbox a new machine when it wakes, with its files but without /tmp. */
export const BOAT_RECORDS = '/var/lib/cswe/commands';

const API = 'https://boat.dev/api/v1';
const LOOK_MS = 250;
/** How long Boat may say nothing of a sandbox that starts, or is being saved. */
const SILENT_MS = 15_000;

// How long one start may take until its tunnel is open, one call of it to Boat, and one to the tunnels' service, which
// tries for a minute by itself.
const START_MS = 10 * 60_000;
const CALL_MS = 20_000;
/** How long a save may still go on that is only waited for to delete it. Seen: up to 45 seconds. */
const DROP_MS = 2 * 60_000;
// A look that hangs must leave time for the next, before a sandbox that starts counts as silent.
const ANSWER_MS = 5000;
const TUNNEL_MS = 90_000;

// How a sandbox is found again. The installation is this server's own ID, as at every provider.
export const WORKSPACE_LABEL = 'cloud-swe-workspace';
const INSTALLATION_LABEL = 'cloud-swe-installation';

function within(signal: AbortSignal, ms: number) {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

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
const Identity = z.object({ sshKey: z.string().min(1), certificate: z.string().min(1) });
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

/**
 * The last starts of an hour or a day are kept for what a person asks for. Boat says how many are left only of the window
 * with the fewest. After a start that is mostly the minute, with 11, so the others are named from about here on down.
 */
const RESERVED_STARTS = 10;

/** Until when no more than those are left, as far as Boat has said. */
let scarceUntil = 0;

/** Reads what Boat says of the starts that are left, which only the answer to a start does. */
function noteStarts(header: string | null) {
  const [, window, left, seconds] = /"starts-(\w+)";r=(\d+);t=(\d+)/.exec(header ?? '') ?? [];

  const isLow = Number(left) <= RESERVED_STARTS;

  // With so few left of the minute, the hour and the day may have few too, or not.
  if (!window || (window === 'minute' && isLow)) return;
  // Starts come back one by one, and each start tells again. So this is believed for an hour at most.
  scarceUntil = isLow ? Date.now() + Math.min(Number(seconds), 3600) * 1000 : 0;
}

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

  noteStarts(response.headers.get('RateLimit'));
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

const look = async (env: BoatKey, sandboxId: string, signal: AbortSignal) =>
  One.parse(await ask(env, 'GET', pathOf(sandboxId), within(signal, ANSWER_MS))).sandbox;

const isExpired = (error: unknown) => error instanceof WorkspaceError && error.reason === 'expired';

/** Looks again and again. One look without an answer says nothing, only `SILENT_MS` without any do. */
function watch<T>(lookAgain: () => Promise<T>, signal: AbortSignal) {
  let answered = Date.now();

  return (): Promise<T> =>
    runAbortable(
      tryAsync(lookAgain).pipe(
        Effect.tap(() => Effect.sync(() => void (answered = Date.now()))),
        Effect.retry({
          while: (error) => !isExpired(error) && Date.now() - answered <= SILENT_MS,
          schedule: Schedule.spaced(LOOK_MS),
        }),
      ),
      signal,
    );
}

/** `running` is said of a sandbox that Boat calls ready, before anything of ours has reached it. */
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

async function inspect(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<WorkspaceState> {
  try {
    return stateOf(await look(env, sandboxId, signal));
  } catch (error) {
    if (isExpired(error)) return 'deleted';
    throw error;
  }
}

/** One call to the service that holds the tunnels, on this machine. */
async function tunnels(
  env: Pick<ProviderKeys, 'TUNNELS_SOCKET'>,
  method: Method,
  path: string,
  signal: AbortSignal,
  body?: object,
) {
  if (!env.TUNNELS_SOCKET) throw new WorkspaceError('configuration');

  return fetch(`http://tunnels/v1${path}`, {
    unix: env.TUNNELS_SOCKET,
    method,
    body: body instanceof Uint8Array || body === undefined ? body : JSON.stringify(body),
    signal,
    // Bun would cut a connection that is quiet for 5 minutes, as one that waits for a command's end is.
    timeout: false,
  });
}

/** The starts that are going on. */
const starting = new Map<string, { state: Promise<WorkspaceState>; stop: AbortController }>();

/** Closes the tunnel, and ends a start that is still at work on it. The next start looks at the sandbox anew. */
async function closeTunnel(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
  starting.get(sandboxId)?.stop.abort(new WorkspaceError('unavailable'));
  starting.delete(sandboxId);
  const response = await tunnels(env, 'DELETE', `/sandboxes/${sandboxId}`, signal);

  if (!response.ok) throw new WorkspaceError('unavailable');
}

/**
 * The headers of each sandbox, for the next time its tunnel is opened: the service that holds the tunnels forgets them
 * when it restarts. After a restart of this server none are known until it has given them all again (`hasHeaders`).
 */
const headersOf = new Map<string, HostHeaders>();

/** Where the headers come from that a sandbox should have, for a tunnel that opens while they aren't known here. */
let wantedHeaders: (sandboxId: string) => Promise<HostHeaders> = async () => ({});
export const headersFrom = (source: typeof wantedHeaders) => void (wantedHeaders = source);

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

/** Lets this server in, at the address it has now. */
const letIn = async (env: ProviderKeys, sandboxId: string, start: AbortSignal) => {
  const signal = within(start, CALL_MS);
  const inboundAllow = [await askAddress(env, signal)];
  await ask(env, 'PUT', `${pathOf(sandboxId)}/network`, signal, { inbound: 'boat-only', inboundAllow });
};

/** What the tunnels' service logs in with, and the certificate that a sandbox must know. */
export const readIdentity = async (env: Pick<ProviderKeys, 'TUNNELS_SOCKET'>, signal: AbortSignal) =>
  Identity.parse(await (await tunnels(env, 'GET', '/identity', signal)).json());

/** The address of a sandbox and the key it proves itself with, from Boat and never from the sandbox. */
async function login(env: ProviderKeys, sandboxId: string, start: AbortSignal) {
  const signal = within(start, CALL_MS);
  const { sshKey } = await readIdentity(env, signal);

  const { hostKey, sshEndpoint, machineIp } = Login.parse(
    await ask(env, 'POST', `${pathOf(sandboxId)}/sshkey`, signal, { key: sshKey }),
  );

  const address = sshEndpoint ?? (machineIp && `${machineIp}:22`);

  if (!address) throw new WorkspaceError('invalid_response');

  return { address, hostKey };
}

/** Opens the tunnel of a sandbox that is ready. The agent's programs use it from then on. */
async function openTunnel(env: ProviderKeys, sandboxId: string, chat: string | undefined, signal: AbortSignal) {
  const place = await login(env, sandboxId, signal);
  const wanted = headersOf.get(sandboxId) ?? (await wantedHeaders(sandboxId));
  // Some may have been set meanwhile.
  let headers = headersOf.get(sandboxId) ?? wanted;

  const give = async (route: string, body: object) => {
    const response = await tunnels(env, 'PUT', `/sandboxes/${sandboxId}${route}`, within(signal, TUNNEL_MS), body);
    if (!response.ok) throw new WorkspaceError('unavailable', response.status);
  };

  await give('', { ...place, chat, headers });
  // Set while it opened, when there was no tunnel yet to set them at, or while the last ones were on their way.
  for (let newer = headersOf.get(sandboxId); newer && newer !== headers; newer = headersOf.get(sandboxId)) {
    headers = newer;
    await give('/headers', { headers });
  }
}

/**
 * Waits for a sandbox that Boat starts. `reachable` is called with its address once it has a machine, before it is ready.
 * One that may hold logins of the account is stopped, and this throws `has_logins`.
 */
export async function untilReady(
  env: BoatKey,
  sandboxId: string,
  signal: AbortSignal,
  reachable?: (address: string) => void,
) {
  const next = watch(() => look(env, sandboxId, signal), signal);
  let early = false;

  const box = await runAbortable(
    tryAsync(next).pipe(
      Effect.catchIf(isExpired, () => Effect.succeed<Box | 'deleted'>('deleted')),
      Effect.repeat({
        until(seen) {
          if (seen === 'deleted' || stateOf(seen) !== 'starting') return true;
          if (!early && seen.sshEndpoint && seen.state !== 'provisioning') {
            early = true;
            reachable?.(seen.sshEndpoint);
          }

          return false;
        },
        schedule: Schedule.spaced(LOOK_MS),
      }),
    ),
    signal,
  );

  if (box === 'deleted') return 'deleted';
  const state = stateOf(box);

  if (state !== 'running') return state;

  // Boat puts the logins of whoever owns the account into a sandbox unless it is told not to. The agent must never get
  // one of those, so a sandbox that isn't certainly without them is not used, whatever the reason. It may hold a
  // chat's work, so only a caller that knows better deletes it.
  if (box.holdsCreatorLogins !== false) {
    logEvent('Sandbox has logins', { sandbox: sandboxId, provider: 'boat' }, 'error');
    await ask(env, 'POST', `${pathOf(sandboxId)}/stop`, within(signal, CALL_MS), {});
    throw new WorkspaceError('has_logins');
  }

  return state;
}

/**
 * Waits for a sandbox that Boat starts, and opens its tunnel. The connection is made as soon as there is a machine, and
 * nothing is done over it until Boat calls the sandbox ready.
 */
async function untilOpen(env: ProviderKeys, sandboxId: string, chat: string | undefined, signal: AbortSignal) {
  const state = await untilReady(env, sandboxId, signal, (address) => {
    // Only to save time, so what becomes of it doesn't matter.
    void tunnels(env, 'PUT', `/sandboxes/${sandboxId}/early`, signal, { chat, address }).catch(() => undefined);
  });

  if (state !== 'running') return state;

  try {
    await openTunnel(env, sandboxId, chat, signal);

    return state;
  } catch (error) {
    if (signal.aborted) throw error;
  }

  // This server's address may have changed, or the sandbox has gone to sleep meanwhile.
  await letIn(env, sandboxId, signal);
  const now = await untilReady(env, sandboxId, signal);
  if (now === 'running') await openTunnel(env, sandboxId, chat, signal);

  return now;
}

/** Whoever needs a sandbox that starts shares one start, which goes on when one of them gives up. */
async function started(env: ProviderKeys, sandboxId: string, chat: string | undefined, signal: AbortSignal) {
  let start = starting.get(sandboxId);

  if (!start) {
    const stop = new AbortController();
    const mine = { stop, state: untilOpen(env, sandboxId, chat, within(stop.signal, START_MS)) };

    const over = (state?: WorkspaceState) => {
      if (starting.get(sandboxId) !== mine) return;
      starting.delete(sandboxId);
      // What was made early for a start that came to nothing.
      if (state !== 'running') void closeTunnel(env, sandboxId, AbortSignal.timeout(CALL_MS)).catch(() => undefined);
    };

    // It may fail when nobody waits any more.
    mine.state.then(over, () => over());
    starting.set(sandboxId, mine);
    start = mine;
  }

  try {
    return await untilAborted(start.state, signal);
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  }
}

function open(env: ProviderKeys, sandboxId: string, chat?: string): SandboxApi {
  const send = (method: Method, route: string, signal: AbortSignal, body?: object) =>
    tunnels(env, method, `/sandboxes/${sandboxId}${route}`, signal, body);

  const request = checked('boat', sandboxId, async (method, route, signal, body) => {
    const response = await send(method, route, signal, body);

    // Without a tunnel nothing was done: the service that holds them has restarted, or gave this one up.
    if (response.status !== 409 || (await errorName(response.clone())) !== 'paused') return response;

    if ((await started(env, sandboxId, chat, signal)) !== 'running') return response;

    return send(method, route, signal, body);
  });

  const guest = guestApi(request);

  return {
    ...guest,
    connect: (signal) => guest.info('.', signal),
    async setHeaders(headers) {
      headersOf.set(sandboxId, headers);
      const response = await send('PUT', '/headers', AbortSignal.timeout(10_000), { headers });

      // One that sleeps has no tunnel, and gets them with its next one.
      if (!response.ok && (await errorName(response)) !== 'paused') throw new WorkspaceError('unavailable');
    },
    hasHeaders: () => headersOf.has(sandboxId),
  };
}

/** Deletes a sandbox and its files, unless it is gone. */
export async function erase(env: BoatKey, sandboxId: string, signal: AbortSignal) {
  await ask(env, 'DELETE', pathOf(sandboxId), signal, undefined, { 'X-Ascii-Confirm-Delete': sandboxId }).catch(
    (error) => {
      if (!isExpired(error)) throw error;
    },
  );
}

async function remove(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
  headersOf.delete(sandboxId);
  await erase(env, sandboxId, signal);
  await closeTunnel(env, sandboxId, signal);
}

/** Every sandbox with this label, all pages. */
export async function labelled(env: BoatKey, label: string, value: string, signal: AbortSignal) {
  const boxes: Box[] = [];

  for (let cursor: string | null | undefined; cursor !== null;) {
    const page = await ask(
      env,
      'GET',
      `/sandboxes?${query({ label: `${label}=${value}`, limit: '200', ...(cursor && { cursor }) })}`,
      signal,
    );

    const { sandboxes, pageInfo } = Page.parse(page);
    boxes.push(...sandboxes);
    cursor = pageInfo.nextCursor;
  }

  // Never one that Boat lists although it hasn't the label.
  return boxes.filter((box) => box.labels[label] === value && stateOf(box) !== 'deleted');
}

/** What every new sandbox is asked for with. */
async function wantedOf(env: ProviderKeys, workspaceId: string, installationId: string, signal: AbortSignal) {
  if (!env.BOAT_IDLE_MINUTES) throw new WorkspaceError('configuration');
  const inboundAllow = [ownAddress ?? (await askAddress(env, signal))];

  return {
    type: 'default',
    ttlSeconds: boatIdleSeconds({ BOAT_IDLE_MINUTES: env.BOAT_IDLE_MINUTES }),
    labels: { [WORKSPACE_LABEL]: workspaceId, [INSTALLATION_LABEL]: installationId },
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

const pollAfter = <T>(delay: number, step: () => Promise<T>, until: (seen: T) => boolean, signal: AbortSignal) =>
  runAbortable(Effect.sleep(delay).pipe(Effect.andThen(tryAsync(step)), Effect.repeat({ until })), signal);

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
  const signal = AbortSignal.timeout(DROP_MS);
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
 * How long a sandbox is asked for whose answer got lost, and how long to wait before each next time. Boat takes the key of
 * a create that came to nothing for one that still goes on, for two minutes.
 */
const COPY_ANSWER_MS = 150_000;
const COPY_RETRY_MS = 3000;

/**
 * Asks for a sandbox with the files of a save, and again when it may have been made without an answer: with the same key,
 * Boat gives the one that it made. Giving up doesn't end this, or nobody would know what to delete.
 */
function startFrom(env: ProviderKeys, name: string, wanted: object, heard: CopyRequest['heard']) {
  const since = Date.now();
  const isCleanRefusal = (error: unknown): error is WorkspaceError =>
    error instanceof WorkspaceError && madeNothing(error);

  return tryAsync(() => make(env, '/sandboxes', name, { from: name, ...wanted }, AbortSignal.timeout(CALL_MS))).pipe(
    Effect.tap(() => Effect.sync(() => heard?.())),
    Effect.tapError((error) => Effect.sync(() => isCleanRefusal(error) && heard?.(error))),
    // Boat may still be at work on it.
    Effect.retry({
      while: (error) => !isCleanRefusal(error) && Date.now() - since <= COPY_ANSWER_MS,
      schedule: Schedule.spaced(COPY_RETRY_MS),
    }),
    Effect.mapError((error) => (isCleanRefusal(error) ? error : new WorkspaceError('uncertain'))),
    Effect.runPromise,
  );
}

/**
 * Copies are made one at a time: the plan pays for a few names only, and just the answer to a start says how many starts
 * are left.
 */
const copying = oneAtATime();

/**
 * Saves a sandbox under a name of its own, starts another one from that, and deletes the name again. Also returns the
 * containers that may be in the save.
 */
const saveAndStart = (env: ProviderKeys, request: CopyRequest, wanted: object, signal: AbortSignal) =>
  copying('copy', async () => {
    const { from, installationId, heard } = request;

    const checkStarts = () => {
      if (Date.now() < scarceUntil) throw new WorkspaceError('no_starts');
      signal.throwIfAborted();
    };

    checkStarts();
    const name = copyNames(installationId) + crypto.randomUUID().slice(0, 8);
    namesInUse.add(name);

    try {
      const parent = open(env, from);
      const before = await containersOf(parent);
      await save(env, from, name, signal);
      // Again, for one that was made only while it went on. A parent that has just been woken has all of its own by now.
      const after = await containersOf(parent, before.at);
      checkStarts();
      const containers = new Set([...before.names, ...after.names]);

      return { id: (await startFrom(env, name, wanted, heard)).id, containers };
    } finally {
      // What was started from it doesn't need it any more. One that stays is deleted by the next sweep.
      void dropSave(env, name)
        .catch(() => undefined)
        .finally(() => namesInUse.delete(name));
    }
  });

/** Makes a sandbox with the files of another one, which must be awake. */
async function copy(env: ProviderKeys, request: CopyRequest, signal: AbortSignal) {
  const { to, chat, installationId } = request;
  // One that an earlier try made is of an older save, and nobody has worked in it.
  await deleteCopy(env, to, signal);
  // Without `keepFiles` Boat removes what looks like a login of the agent's own, such as one in ~/.npmrc.
  const wanted = { ...(await wantedOf(env, to, installationId, signal)), keepFiles: true };
  const { id, containers } = await saveAndStart(env, request, wanted, signal);

  // Whoever waited has given up, and may have looked for it too early.
  if (signal.aborted) await erase(env, id, AbortSignal.timeout(CALL_MS));
  signal.throwIfAborted();

  try {
    if ((await started(env, id, chat, signal)) !== 'running') throw new WorkspaceError('unavailable');
    const child = open(env, id, chat);
    await removeTraces(child, BOAT_RECORDS);
    await removeContainers(child, containers);

    return id;
  } catch (error) {
    // Whatever refused something after the start, the sandbox is there.
    throw error instanceof WorkspaceError && madeNothing(error) ? new WorkspaceError('unavailable') : error;
  }
}

async function deleteCopy(env: ProviderKeys, workspaceId: string, signal: AbortSignal) {
  for (const { id } of await labelled(env, WORKSPACE_LABEL, workspaceId, signal)) await remove(env, id, signal);
}

export const boat: Provider = {
  // Boat keeps the key of a create for a day only. After that, or when a setting has changed since, the label finds it.
  async recover(env, { workspaceId }, signal) {
    const boxes = await labelled(env, WORKSPACE_LABEL, workspaceId, signal);

    if (boxes.length > 1) throw new WorkspaceError('uncertain');
    const [box] = boxes;

    if (!box) return null;
    // Its start failed before anything was saved, so there is nothing to lose, and nothing that it could wake from.
    if (box.state !== 'error' || box.snapshotCompletedAt) return box.id;
    await erase(env, box.id, signal);

    return null;
  },
  async create(env, { workspaceId }, { installationId, once }, signal) {
    if (!env.BOAT_SNAPSHOT) throw new WorkspaceError('configuration');
    const wanted = {
      from: env.BOAT_SNAPSHOT,
      name: `cloud-swe-${workspaceId}`,
      ...(await wantedOf(env, workspaceId, installationId, signal)),
    };

    try {
      return (await make(env, '/sandboxes', once, wanted, signal)).id;
    } catch (error) {
      // It is the snapshot that is gone.
      throw isExpired(error) ? new WorkspaceError('configuration') : error;
    }
  },
  async list(env, installationId, signal) {
    return (await labelled(env, INSTALLATION_LABEL, installationId, signal)).map(
      ({ id, labels, createdAt }): ListedSandbox => ({
        sandboxId: id,
        installationId: labels[INSTALLATION_LABEL],
        startedAt: Date.parse(createdAt ?? ''),
      }),
    );
  },
  inspect,
  async renew(env, sandboxId, ttlSeconds, signal) {
    await ask(env, 'PATCH', pathOf(sandboxId), signal, { ttlSeconds });
  },
  async resume(env, sandboxId, ttlSeconds, signal, { aside, goesBack }) {
    const next = watch(() => look(env, sandboxId, signal), signal);
    let box = await next();
    const state = stateOf(box);

    if (state === 'deleted') throw new WorkspaceError('expired');
    if (state !== 'stopped') return boat.renew(env, sandboxId, ttlSeconds, signal);
    // It may get the same address again, where the old tunnel would seem to work.
    await closeTunnel(env, sandboxId, signal);
    // Without `keepFiles` Boat removes what looks like a login of the agent's own, such as one in ~/.npmrc.
    const wanted = { ...START, keepFiles: true, ttlSeconds };

    for (;;) {
      // Before the start, so that a stop of the server right after it doesn't hide what is gone.
      if (box.state === 'error') goesBack(box.snapshotCompletedAt ?? undefined);

      try {
        await ask(env, 'POST', `${pathOf(sandboxId)}/resume`, within(signal, CALL_MS), wanted);
        break;
      } catch (error) {
        const code = (error instanceof BoatError && error.code) || '';

        // An earlier try did it, and only its answer was lost.
        if (code === 'sandbox_resuming') break;
        if (!STILL_SAVES.includes(code)) throw error;

        // It is no reason to wait in line, nor for others to. A save that fails shows only now, and the sandbox then has
        // its last one.
        await aside(async () => {
          box = await pollAfter(1000, next, ({ state: current }) => current !== 'archiving', signal);
        });
      }
    }
  },
  async sleep(env, sandboxId, signal) {
    await ask(env, 'POST', `${pathOf(sandboxId)}/stop`, signal, {});
    await closeTunnel(env, sandboxId, signal);
  },
  delete: remove,
  copy,
  deleteCopy,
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
  hasSpareStart: () => Date.now() >= scarceUntil,
  open,
  started,
};
