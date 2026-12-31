// What every provider of sandboxes in the cloud shares. A sandbox there is a machine of somebody else's that this server
// reaches over SSH, through a tunnel of its own (tunnels.ts): all that happens inside one goes through it, and so do the
// requests that get a secret header. A provider's own file says only how its API makes, finds, wakes, copies and stops
// a machine (`Cloud`), and `cloudProvider` makes the rest.

import { Effect, Schedule } from 'effect';

import { oneAtATime, runAbortable, timeoutSignal, tryAsync, untilAborted } from '../lib/concurrency.ts';
import { logCallFailed, logEvent } from '../lib/errors.ts';
import { madeNothing, WorkspaceError } from './errors.ts';
import { checked, errorName, guestApi, type Method } from './guest.ts';
import type {
  CopyPrep,
  CopyRequest,
  ListedSandbox,
  Provider,
  ProviderKeys,
  ProviderPolicy,
  SandboxApi,
  WorkspaceState,
} from './provider.ts';
import type { WorkspaceProvider } from './store.ts';
import { giveTunnel, headersOf, type Place, preloadHeaders, readIdentity, tunnels } from './tunnels.ts';

const LOOK_MS = 250;
/** How long a provider may say nothing of a sandbox that starts, or is being saved. */
const SILENT_MS = 15_000;
// How long one start may take until its tunnel is open, one call of it to the provider, and one to the tunnels' service,
// which tries for a minute by itself.
const START_MS = 10 * 60_000;
export const CALL_MS = 20_000;
const TUNNEL_MS = 90_000;
/** How long one look may take. One that hangs must leave time for the next, before a sandbox that starts counts as silent. */
export const ANSWER_MS = 5000;

// How a sandbox is found again. The installation is this server's own ID, as at every provider.
export const WORKSPACE_LABEL = 'cloud-swe-workspace';
const INSTALLATION_LABEL = 'cloud-swe-installation';

/**
 * The last starts of an hour or a day are kept for what a person asks for. How many the plan has, and how many are left of
 * them, the provider says (`Cloud.left`).
 */
export const RESERVED_STARTS = 10;

/** Where commands are recorded. A sandbox may get a new machine when it wakes, with its files but without /tmp. */
export const CLOUD_RECORDS = '/var/lib/cswe/commands';

/** How long one stays awake after its last use. */
export const idleSeconds = ({ SANDBOX_IDLE_MINUTES }: Pick<ProviderKeys, 'SANDBOX_IDLE_MINUTES'>) =>
  Math.round((SANDBOX_IDLE_MINUTES ?? 15) * 60);

/** What holds at every one of them. */
export const CLOUD_POLICY = {
  recordsDir: CLOUD_RECORDS,
  timeouts: { copy: '10 minutes', resume: '10 minutes' },
  keepDays: 14,
  idleSeconds,
  room: (env: Parameters<ProviderPolicy['room']>[0]) => ({
    waitMs: env.CLOUD_WAIT_MS,
    silentMs: env.CLOUD_SILENT_MS,
    pauses: true,
    restMs: env.CLOUD_REST_MS,
  }),
} satisfies Omit<ProviderPolicy, 'activeFloorIdle' | 'copyLacks'>;

/** What a provider says of one of its sandboxes, in this server's words. */
export type Machine = {
  id: string;
  /** `running` before anything of ours has reached it. */
  state: WorkspaceState;
  labels: Record<string, string>;
  createdAt: string | undefined;
  /** It still falls asleep, and can't be woken before that is done. */
  isFallingAsleep: boolean;
  /** Its machine was lost, so its next start goes back to its last save. */
  lost?: { savedAt: string | undefined };
  /** Its first start failed before anything was saved: there is nothing to lose, and nothing it could wake from. */
  cameToNothing: boolean;
  /** Where it answers, once it does while it starts. */
  address?: string;
  /** Whether logins of the account's owner may be in it. */
  mayHoldLogins: boolean;
};

/** What the plan allows now. `Infinity` where it sets no limit. */
type Left = {
  /** New sandboxes and copies, by the hour or the day, whichever has fewer. */
  creates: number;
  /** The same for waking one. */
  wakes: number;
  /** How many more may be there, or be awake, at once. */
  sandboxes: number;
};

export type Wanted = { workspaceId: string; labels: Record<string, string> };

export type CloneRequest = Pick<CopyRequest, 'from' | 'installationId' | 'batch' | 'heard'> &
  Wanted & {
    parent: SandboxApi;
    /** Throws when no copy may be started now, or when nobody waits for one any more. Asked right before a late start. */
    checkRoom: () => Promise<void>;
    /** Serializes the room check and sandbox start across copies so each sees what the last one left. */
    serialize: <T>(work: () => Promise<T>) => Promise<T>;
  };

/** A new sandbox with another one's files. `settle` removes the parent's traces and containers, none of which may have run. */
type Clone = { id: string; settle: (copy: SandboxApi, records: string) => Promise<unknown> };

/** The API of one provider. A failure is a `WorkspaceError`, `expired` when there is no such sandbox. */
export interface Cloud {
  readonly name: Exclude<WorkspaceProvider, 'docker'>;
  readonly policy: ProviderPolicy;
  look(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<Machine>;
  /** Every sandbox with this label, all pages. */
  list(env: ProviderKeys, label: string, value: string, signal: AbortSignal): Promise<Machine[]>;
  /** Makes one from the saved image. Asked again with the same key, it returns the one that is there already. */
  make(env: ProviderKeys, wanted: Wanted, once: string, signal: AbortSignal): Promise<string>;
  /** Starts one that sleeps, or returns `falls asleep` when that isn't possible yet. */
  wake(
    env: ProviderKeys,
    sandboxId: string,
    ttlSeconds: number,
    signal: AbortSignal,
  ): Promise<'falls asleep' | undefined>;
  readonly renew: Provider['renew'];
  readonly sleep: Provider['sleep'];
  /** Deletes one with its files. It may fail with `expired`. */
  erase(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<void>;
  /** Lets the owner of this SSH key in, and says where. */
  login(env: ProviderKeys, sandboxId: string, sshKey: string, signal: AbortSignal): Promise<Place>;
  /** Lets this server's address in, at a provider that lets in only those it is told of. Asked for when a login failed. */
  letIn?(env: ProviderKeys, sandboxId: string, signal: AbortSignal): Promise<void>;
  /** After a failure for which `madeNothing` doesn't hold there may be one. */
  clone(env: ProviderKeys, request: CloneRequest, signal: AbortSignal): Promise<Clone>;
  /** Starts preparing a copy's save early before `clone` is called, where that uses no start. */
  readonly prepareCopy?: (env: ProviderKeys, from: string, installationId: string, parent: SandboxApi) => CopyPrep;
  readonly tidy?: Provider['tidy'];
  /** Asked for each time it matters, so a change of the plan counts at once. */
  left(env: ProviderKeys, signal: AbortSignal): Promise<Left>;
}

export function within(signal: AbortSignal, ms: number) {
  return AbortSignal.any([signal, timeoutSignal(ms)]);
}

export const isExpired = (error: unknown) => error instanceof WorkspaceError && error.reason === 'expired';

/** Looks again and again. One look without an answer says nothing, only `SILENT_MS` without any do. */
export function watch<T>(lookAgain: () => Promise<T>, signal: AbortSignal) {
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

export const pollAfter = <T>(delay: number, step: () => Promise<T>, until: (seen: T) => boolean, signal: AbortSignal) =>
  runAbortable(Effect.sleep(delay).pipe(Effect.andThen(tryAsync(step)), Effect.repeat({ until })), signal);

/**
 * How long a copy is asked for whose answer got lost, and how long to wait before each next time. Boat takes the key of a
 * create that came to nothing for one that still goes on, for two minutes.
 */
const COPY_ANSWER_MS = 150_000;
const COPY_RETRY_MS = 3000;

/**
 * Asks for a copy, and again when it may have been made without an answer: `start` has one key for all its tries, by which
 * the provider gives the one that it made. Giving up doesn't end this, or nobody would know what to delete.
 */
export function askUntilSaid<T>(start: () => Promise<T>, heard: CopyRequest['heard']) {
  const since = Date.now();
  const isCleanRefusal = (error: unknown): error is WorkspaceError =>
    error instanceof WorkspaceError && madeNothing(error);

  return tryAsync(start).pipe(
    Effect.tap(() => Effect.sync(() => heard?.())),
    Effect.tapError((error) => Effect.sync(() => isCleanRefusal(error) && heard?.(error))),
    // The provider may still be at work on it.
    Effect.retry({
      while: (error) => !isCleanRefusal(error) && Date.now() - since <= COPY_ANSWER_MS,
      schedule: Schedule.spaced(COPY_RETRY_MS),
    }),
    Effect.mapError((error) => (isCleanRefusal(error) ? error : new WorkspaceError('uncertain'))),
    Effect.runPromise,
  );
}

/** Deletes a sandbox and its files, unless it is gone. */
export async function erase(cloud: Cloud, env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
  await cloud.erase(env, sandboxId, signal).catch((error) => {
    if (!isExpired(error)) throw error;
  });
}

/** Every sandbox with this label that is there. */
export async function labelled(cloud: Cloud, env: ProviderKeys, label: string, value: string, signal: AbortSignal) {
  // Never one that is listed although it hasn't the label.
  return (await cloud.list(env, label, value, signal)).filter(
    ({ labels, state }) => labels[label] === value && state !== 'deleted',
  );
}

/**
 * Waits for a sandbox that starts. `reachable` is called with its address once it has a machine, before it is ready. One
 * that may hold logins of the account is stopped, and this throws `has_logins`.
 */
export async function untilReady(
  cloud: Cloud,
  env: ProviderKeys,
  sandboxId: string,
  signal: AbortSignal,
  reachable?: (address: string) => void,
): Promise<WorkspaceState> {
  const next = watch(() => cloud.look(env, sandboxId, within(signal, ANSWER_MS)), signal);
  let early = false;

  const machine = await runAbortable(
    tryAsync(next).pipe(
      Effect.catchIf(isExpired, () => Effect.succeed<Machine | 'deleted'>('deleted')),
      Effect.repeat({
        until(seen) {
          if (seen === 'deleted' || seen.state !== 'starting') return true;
          if (!early && seen.address) {
            early = true;
            reachable?.(seen.address);
          }

          return false;
        },
        schedule: Schedule.spaced(LOOK_MS),
      }),
    ),
    signal,
  );

  if (machine === 'deleted' || machine.state !== 'running') return machine === 'deleted' ? machine : machine.state;

  // The agent must never get a login of whoever owns the account, so a sandbox that isn't certainly without them is not
  // used, whatever the reason. It may hold a chat's work, so only a caller that knows better deletes it.
  if (machine.mayHoldLogins) {
    logEvent('Sandbox has logins', { sandbox: sandboxId, provider: cloud.name }, 'error');
    await cloud.sleep(env, sandboxId, within(signal, CALL_MS));
    throw new WorkspaceError('has_logins');
  }

  return machine.state;
}

export function cloudProvider(cloud: Cloud): Provider {
  /** The starts that are going on. */
  const starting = new Map<string, { state: Promise<WorkspaceState>; stop: AbortController }>();

  /** Closes the tunnel, and ends a start that is still at work on it. The next start looks at the sandbox anew. */
  async function closeTunnel(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
    starting.get(sandboxId)?.stop.abort(new WorkspaceError('unavailable'));
    starting.delete(sandboxId);
    const response = await tunnels(env, 'DELETE', `/sandboxes/${sandboxId}`, signal);

    if (!response.ok) throw new WorkspaceError('unavailable');
  }

  /** Opens the tunnel of a sandbox that is ready. The agent's programs use it from then on. */
  async function openTunnel(env: ProviderKeys, sandboxId: string, chat: string | undefined, signal: AbortSignal) {
    const limit = within(signal, CALL_MS);
    const preloaded = preloadHeaders(sandboxId);
    const { sshKey } = await readIdentity(env, limit);
    const place = await cloud.login(env, sandboxId, sshKey, limit);
    await giveTunnel(env, sandboxId, place, chat, () => within(signal, TUNNEL_MS), preloaded);
  }

  /**
   * Waits for a sandbox that starts, and opens its tunnel. The connection is made as soon as there is a machine, where the
   * provider says so early, and nothing is done over it until the sandbox is said to be ready.
   */
  async function untilOpen(env: ProviderKeys, sandboxId: string, chat: string | undefined, signal: AbortSignal) {
    const state = await untilReady(cloud, env, sandboxId, signal, (address) => {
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
    await cloud.letIn?.(env, sandboxId, within(signal, CALL_MS));
    const now = await untilReady(cloud, env, sandboxId, signal);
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
        if (state !== 'running') void closeTunnel(env, sandboxId, timeoutSignal(CALL_MS)).catch(() => undefined);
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

    const request = checked(cloud.name, sandboxId, async (method, route, signal, body) => {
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
        const response = await send('PUT', '/headers', timeoutSignal(10_000), { headers });

        // One that sleeps has no tunnel, and gets them with its next one.
        if (!response.ok && (await errorName(response)) !== 'paused') throw new WorkspaceError('unavailable');
      },
      hasHeaders: () => headersOf.has(sandboxId),
    };
  }

  async function remove(env: ProviderKeys, sandboxId: string, signal: AbortSignal) {
    headersOf.delete(sandboxId);
    await erase(cloud, env, sandboxId, signal);
    await closeTunnel(env, sandboxId, signal);
  }

  /** What the plan allows now, or nothing when nobody says: the provider then refuses by itself what it doesn't. */
  const leftOf = (env: ProviderKeys, signal: AbortSignal) =>
    cloud.left(env, within(signal, ANSWER_MS)).catch((error: unknown) => {
      signal.throwIfAborted();
      const { reason, status } = error instanceof WorkspaceError ? error : new WorkspaceError('invalid_response');
      logCallFailed(cloud.name, { call: 'limits', reason, status });
    });

  /** Copies are made one at a time, so that each knows how many starts the last one has left. */
  const copying = oneAtATime();

  /** Makes a sandbox with the files of another one, which must be awake. */
  async function copy(env: ProviderKeys, request: CopyRequest, signal: AbortSignal) {
    const { from, to, chat, installationId, batch, heard } = request;
    // One that an earlier try made has older files, and nobody has worked in it.
    await deleteCopy(env, to, signal);

    const checkRoom = async () => {
      const left = await leftOf(env, signal);
      signal.throwIfAborted();
      if (left && left.creates <= RESERVED_STARTS) throw new WorkspaceError('no_starts');
      if (left && left.sandboxes < 1) throw new WorkspaceError('too_many');
    };

    const wanted = { workspaceId: to, labels: labelsOf(to, installationId) };
    const serialize = <T>(work: () => Promise<T>) => copying('copy', work);

    const { id, settle } = await cloud.clone(
      env,
      { ...wanted, from, installationId, batch, heard, parent: open(env, from), checkRoom, serialize },
      signal,
    );

    // Whoever waited has given up, and may have looked for it too early.
    if (signal.aborted) await erase(cloud, env, id, timeoutSignal(CALL_MS));
    signal.throwIfAborted();

    try {
      if ((await started(env, id, chat, signal)) !== 'running') throw new WorkspaceError('unavailable');
      const child = open(env, id, chat);
      await settle(child, cloud.policy.recordsDir);

      return id;
    } catch (error) {
      // Whatever refused something after the start, the sandbox is there.
      throw error instanceof WorkspaceError && madeNothing(error) ? new WorkspaceError('unavailable') : error;
    }
  }

  async function deleteCopy(env: ProviderKeys, workspaceId: string, signal: AbortSignal) {
    for (const { id } of await labelled(cloud, env, WORKSPACE_LABEL, workspaceId, signal))
      await remove(env, id, signal);
  }

  const { prepareCopy } = cloud;

  return {
    policy: cloud.policy,
    // A provider keeps the key of a create for some days at most. After that, or when a setting has changed since, the
    // label finds it.
    async recover(env, { workspaceId }, signal) {
      const machines = await labelled(cloud, env, WORKSPACE_LABEL, workspaceId, signal);

      if (machines.length > 1) throw new WorkspaceError('uncertain');
      const [machine] = machines;

      if (!machine?.cameToNothing) return machine?.id ?? null;
      await erase(cloud, env, machine.id, signal);

      return null;
    },
    create: (env, { workspaceId }, { installationId, once }, signal) =>
      cloud.make(env, { workspaceId, labels: labelsOf(workspaceId, installationId) }, once, signal),
    async list(env, installationId, signal) {
      return (await labelled(cloud, env, INSTALLATION_LABEL, installationId, signal)).map(
        ({ id, labels, createdAt }): ListedSandbox => ({
          sandboxId: id,
          installationId: labels[INSTALLATION_LABEL],
          startedAt: Date.parse(createdAt ?? ''),
        }),
      );
    },
    async inspect(env, sandboxId, signal) {
      try {
        return (await cloud.look(env, sandboxId, within(signal, ANSWER_MS))).state;
      } catch (error) {
        if (isExpired(error)) return 'deleted';
        throw error;
      }
    },
    renew: cloud.renew,
    async resume(env, sandboxId, ttlSeconds, signal, { aside, goesBack }) {
      const next = watch(() => cloud.look(env, sandboxId, within(signal, ANSWER_MS)), signal);
      let machine = await next();

      if (machine.state === 'deleted') throw new WorkspaceError('expired');
      if (machine.state !== 'stopped') return cloud.renew(env, sandboxId, ttlSeconds, signal);
      // It may get the same address again, where the old tunnel would seem to work.
      await closeTunnel(env, sandboxId, signal);

      for (;;) {
        // Before the start, so that a stop of the server right after it doesn't hide what is gone.
        if (machine.lost) goesBack(machine.lost.savedAt);
        if (!(await cloud.wake(env, sandboxId, ttlSeconds, within(signal, CALL_MS)))) break;

        // It is no reason to wait in line, nor for others to. A save that fails shows only now, and the sandbox then has
        // its last one.
        await aside(async () => {
          machine = await pollAfter(1000, next, ({ isFallingAsleep }) => !isFallingAsleep, signal);
        });
      }
    },
    async sleep(env, sandboxId, signal) {
      await cloud.sleep(env, sandboxId, signal);
      await closeTunnel(env, sandboxId, signal);
    },
    delete: remove,
    copy,
    ...(prepareCopy && {
      prepareCopy: (env: ProviderKeys, from: string, installationId: string, chat?: string) =>
        prepareCopy(env, from, installationId, open(env, from, chat)),
    }),
    deleteCopy,
    tidy: cloud.tidy,
    async hasSpareStart(env, kind, signal) {
      const left = await leftOf(env, signal);

      return !left || left[kind] > RESERVED_STARTS;
    },
    open,
    started,
  };
}

const labelsOf = (workspaceId: string, installationId: string) => ({
  [WORKSPACE_LABEL]: workspaceId,
  [INSTALLATION_LABEL]: installationId,
});
