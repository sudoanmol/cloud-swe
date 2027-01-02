import { posix } from 'node:path';

import { type Duration, Effect, Schedule } from 'effect';

import type { Env } from '../env.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import { logCallFailed } from '../lib/errors.ts';
import { boat } from './boat.ts';
import { docker } from './docker.ts';
import { isShortage, WorkspaceError } from './errors.ts';
import { instabox } from './instabox.ts';
import type {
  CopyPrep,
  CopyRequest,
  CreateStamp,
  ListedSandbox,
  Provider,
  ProviderKeys,
  ProviderPolicy,
  Resuming,
  SandboxApi,
  WorkspaceState,
} from './provider.ts';
import type { SessionCreation, WorkspaceEntry, WorkspaceProvider } from './store.ts';

const PROVIDERS = { boat, docker, instabox } satisfies Record<WorkspaceProvider, Provider>;

export const providerPolicy = (provider: WorkspaceProvider): ProviderPolicy => PROVIDERS[provider].policy;

/** The providers the server has what it needs to ask for a sandbox. New ones are made at `WORKSPACE_BACKEND`. */
export const configuredProviders = (env: ProviderKeys): WorkspaceProvider[] => [
  ...(env.DOCKER_SANDBOX_URL && env.DOCKER_SANDBOX_TOKEN ? (['docker'] as const) : []),
  ...(env.BOAT_API_KEY ? (['boat'] as const) : []),
  ...(env.INSTABOX_API_KEY ? (['instabox'] as const) : []),
];

/** A sandbox where it was made, which need not be where new ones are. The rest is for the log. */
type Made = Pick<WorkspaceEntry, 'provider' | 'sandboxId'> & Partial<Pick<WorkspaceEntry, 'id' | 'sessionId'>>;

/** One call to a provider: its answer, or why there is none within `timeout`. */
const call = <A>(
  { provider, id, sessionId }: Omit<Made, 'sandboxId'>,
  timeout: Duration.Input,
  run: (provider: Provider, signal: AbortSignal) => Promise<A>,
): Promise<A | WorkspaceError> =>
  Effect.tryPromise({ try: (signal) => run(PROVIDERS[provider], signal), catch: (error) => error }).pipe(
    Effect.timeout(timeout),
    Effect.catch((error) => {
      const failed = error instanceof WorkspaceError ? error : new WorkspaceError('unavailable');
      // A shortage is an answer, which whoever waits for its end logs.
      if (!isShortage(failed.reason))
        logCallFailed(provider, { chat: sessionId, sandbox: id, reason: failed.reason, status: failed.status });

      return Effect.succeed(failed);
    }),
    Effect.runPromise,
  );

const madeFor = (at: WorkspaceProvider, { workspaceId, sessionId }: SessionCreation) => ({
  provider: at,
  id: workspaceId,
  sessionId,
});

/** The sandbox that an earlier try made for the creation, if only its answer was lost. Look before every create. */
export const findWorkspace = (env: ProviderKeys, at: WorkspaceProvider, creation: SessionCreation) =>
  call(madeFor(at, creation), '5 seconds', (provider, signal) => provider.recover(env, creation, signal));

export const createWorkspace = (
  env: ProviderKeys,
  at: WorkspaceProvider,
  creation: SessionCreation,
  stamp: CreateStamp,
) => call(madeFor(at, creation), '30 seconds', (provider, signal) => provider.create(env, creation, stamp, signal));

/**
 * Every sandbox at a provider stamped with this installation's ID, across all pages, or a failure: never part of the list. The stamp is
 * checked here as well, so a provider that ignored the filter can't hand the sweep another installation's sandboxes.
 */
export const listSandboxes = (
  env: ProviderKeys,
  at: WorkspaceProvider,
  installationId: string,
): Promise<ListedSandbox[] | WorkspaceError> =>
  call({ provider: at }, '30 seconds', async (provider, signal) =>
    // A start time that doesn't parse can't be shown old enough, so that sandbox is left alone.
    (await provider.list(env, installationId, signal)).filter(
      (sandbox) => sandbox.installationId === installationId && Number.isFinite(sandbox.startedAt),
    ),
  );

/** Whether the provider has starts left for what no person asked for. When nobody can say, it refuses by itself. */
export const hasSpareStart = async (env: ProviderKeys, provider: WorkspaceProvider, kind: 'creates' | 'wakes') =>
  (await PROVIDERS[provider].hasSpareStart?.(env, kind, timeoutSignal(6000)).catch(() => true)) ?? true;

/**
 * Copies a sandbox, which must be awake, at the provider it was made at, and returns the ID of the copy. In the cloud one
 * is made after the other, each in up to a minute.
 */
export const copyWorkspace = (
  env: ProviderKeys,
  from: Made,
  request: Omit<CopyRequest, 'from'>,
  stopped: AbortSignal,
) =>
  call(
    { provider: from.provider, id: request.to, sessionId: request.chat },
    PROVIDERS[from.provider].policy.timeouts.copy,
    (provider, signal) => provider.copy(env, { ...request, from: from.sandboxId }, AbortSignal.any([signal, stopped])),
  );

/** Starts preparing a copy's save early at providers where that saves time without consuming a start. */
export const prepareCopyWorkspace = (env: ProviderKeys, from: Made, installationId: string): CopyPrep | undefined =>
  PROVIDERS[from.provider].prepareCopy?.(env, from.sandboxId, installationId, from.sessionId);

/** Deletes what copies that were cut off left at a provider, besides the sandboxes, which `listSandboxes` has. */
export const tidyCopies = (env: ProviderKeys, at: WorkspaceProvider, installationId: string) =>
  call({ provider: at }, '30 seconds', async (provider, signal) => provider.tidy?.(env, installationId, signal));

/** Deletes the copy that was made for a workspace, if there is one. */
export const deleteCopy = (env: ProviderKeys, copy: Omit<Made, 'sandboxId'> & Pick<WorkspaceEntry, 'id'>) =>
  call(copy, '30 seconds', (provider, signal) => provider.deleteCopy(env, copy.id, signal));

export const inspectWorkspace = (env: ProviderKeys, made: Made): Promise<WorkspaceState | WorkspaceError> =>
  call(made, '5 seconds', (provider, signal) => provider.inspect(env, made.sandboxId, signal));

export const renewWorkspace = (env: ProviderKeys, made: Made, ttlSeconds: number, isWorking = false) =>
  call(made, '10 seconds', (provider, signal) =>
    ((isWorking && provider.work) || provider.renew)(env, made.sandboxId, ttlSeconds, signal),
  );

const ALONE: Resuming = { aside: (wait) => wait(), goesBack: () => undefined };

/** One that still falls asleep wakes only once it is saved, which takes as long as its files need. That is waited for in `aside`. */
export const resumeWorkspace = (env: ProviderKeys, made: Made, ttlSeconds: number, resuming: Resuming = ALONE) =>
  call(made, PROVIDERS[made.provider].policy.timeouts.resume, (provider, signal) =>
    provider.resume(env, made.sandboxId, ttlSeconds, signal, resuming),
  );

export const sleepWorkspace = (env: ProviderKeys, made: Made) =>
  call(made, '3 minutes', (provider, signal) => provider.sleep(env, made.sandboxId, signal));

export const deleteWorkspace = (env: ProviderKeys, made: Made) =>
  call(made, '30 seconds', (provider, signal) => provider.delete(env, made.sandboxId, signal));

type Looking = ProviderKeys & Pick<Env, 'SANDBOX_LOOK_MS'>;

/**
 * Waits until the sandbox can be used, and returns the state it has then. A provider in the cloud can take minutes to find a
 * machine. At our own server this inspects until the state leaves `starting`; after 30 inspections it gives up and reports the last state it saw. An
 * inspection without an answer says nothing about the sandbox, so only the fifth in a row counts.
 */
export function waitingForWorkspace(env: Looking, made: Made): Effect.Effect<WorkspaceState | WorkspaceError> {
  const { started } = PROVIDERS[made.provider];

  if (started)
    return Effect.promise(() =>
      call(made, '10 minutes', (_, signal) => started(env, made.sandboxId, made.sessionId, signal)),
    );
  let unanswered = 0;

  return Effect.promise(() => inspectWorkspace(env, made)).pipe(
    Effect.tap((state) =>
      Effect.sync(() => {
        unanswered = state instanceof WorkspaceError && state.reason === 'unavailable' ? unanswered + 1 : 0;
      }),
    ),
    Effect.repeat({
      until: (state) => (state !== 'starting' && unanswered === 0) || unanswered === 5,
      times: 29,
      schedule: Schedule.spaced(env.SANDBOX_LOOK_MS),
    }),
  );
}

export const waitForWorkspace = (env: Looking, made: Made): Promise<WorkspaceState | WorkspaceError> =>
  Effect.runPromise(waitingForWorkspace(env, made));

/** A session's sandbox, by its workspace ID, and what the server can do in it. */
export type Sandbox = SandboxApi & {
  id: string;
  records: string;
  /** The absolute directory every command starts in, asked for once per sandbox. */
  root(): Promise<string>;
};

// Each sandbox's home folder by workspace ID. It never changes, and a replacement sandbox has an ID of its own.
const roots = new Map<string, Promise<string>>();

async function findRoot(api: SandboxApi): Promise<string> {
  const { path } = await api.info('.', timeoutSignal(5000));

  if (!path.startsWith('/')) throw new Error('Sandbox did not return an absolute working directory');

  return path.replace(/(.)\/$/, '$1');
}

/** The folder for the records of commands in a sandbox. */
export const recordsAt = (provider: WorkspaceProvider | undefined) =>
  provider ? PROVIDERS[provider].policy.recordsDir : '/tmp';

/** Reaches the sandbox a stored entry names, at the provider it was made at. */
export function openSandbox(
  env: ProviderKeys,
  { id, provider, sandboxId, sessionId }: Made & Pick<WorkspaceEntry, 'id'>,
): Sandbox {
  const api = PROVIDERS[provider].open(env, sandboxId, sessionId);

  return {
    ...api,
    id,
    records: recordsAt(provider),
    root() {
      const known = roots.get(id);

      if (known) return known;

      // A lookup that failed is made again by the next caller.
      const found = findRoot(api).catch((error) => {
        roots.delete(id);
        throw error;
      });

      roots.set(id, found);

      return found;
    },
  };
}

/** A sandbox's home folder, and the folder that an agent's commands and relative paths start in. */
export type Start = { home: string; from: string };

/** Where a path the model wrote is in a sandbox. */
export const sandboxPath = ({ home, from }: Start, path: string) =>
  /^~(\/|$)/.test(path) ? posix.join(home, path.slice(1)) : posix.resolve(from, path);

/** Where the server keeps a file of its own in a sandbox. */
export const platformPath = (root: string, name: string) => posix.join(root, '.cloud-swe', name);
