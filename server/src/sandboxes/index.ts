import { posix } from 'node:path';

import { type Duration, Effect } from 'effect';

import { docker } from './docker.ts';
import { e2b } from './e2b.ts';
import { WorkspaceError } from './errors.ts';
import type { ListedSandbox, Provider, ProviderEnv, ProviderKeys, SandboxApi, WorkspaceState } from './provider.ts';
import type { SessionCreation, WorkspaceEntry } from './store.ts';
import { vm } from './vm.ts';

const PROVIDERS = { docker, e2b, vm } satisfies Record<ProviderEnv['WORKSPACE_BACKEND'], Provider>;

/** Whether the server has what it needs to ask its provider for a sandbox, so a chat that could never have one is refused. */
export const providerConfigured = (env: ProviderEnv): boolean =>
  ({
    docker: Boolean(env.DOCKER_SANDBOX_URL && env.DOCKER_SANDBOX_TOKEN),
    e2b: Boolean(env.E2B_API_KEY),
    vm: Boolean(env.SANDBOX_HOST_URL && env.SANDBOX_HOST_TOKEN),
  })[env.WORKSPACE_BACKEND];

/** One call to the configured provider: its answer, or why there is none within `timeout`. */
const call = <A>(
  env: ProviderEnv,
  timeout: Duration.Input,
  run: (provider: Provider, signal: AbortSignal) => Promise<A>,
): Promise<A | WorkspaceError> =>
  Effect.tryPromise({ try: (signal) => run(PROVIDERS[env.WORKSPACE_BACKEND], signal), catch: (error) => error }).pipe(
    Effect.timeout(timeout),
    Effect.catch((error) =>
      Effect.succeed(error instanceof WorkspaceError ? error : new WorkspaceError('unavailable')),
    ),
    Effect.runPromise,
  );

/**
 * Creates the creation's sandbox, unless an earlier try made it and only its answer was lost: E2B has no idempotency
 * key. The sandbox is stamped with `installationId`, this installation's own ID, which is all the orphan sweep ever
 * lists by.
 */
export async function provisionWorkspace(env: ProviderEnv, creation: SessionCreation, installationId: string) {
  const known = await call(env, '5 seconds', (provider, signal) => provider.recover(env, creation, signal));

  return known ?? call(env, '30 seconds', (provider, signal) => provider.create(env, creation, installationId, signal));
}

/**
 * Every sandbox stamped with this installation's ID, across all pages, or a failure: never part of the list. The stamp is
 * checked here as well, so a provider that ignored the filter can't hand the sweep another installation's sandboxes.
 */
export const listSandboxes = (env: ProviderEnv, installationId: string): Promise<ListedSandbox[] | WorkspaceError> =>
  call(env, '30 seconds', async (provider, signal) =>
    // A start time that doesn't parse can't be shown old enough, so that sandbox is left alone.
    (await provider.list(env, installationId, signal)).filter(
      (sandbox) => sandbox.installationId === installationId && Number.isFinite(sandbox.startedAt),
    ),
  );

export const inspectWorkspace = (env: ProviderEnv, sandboxId: string): Promise<WorkspaceState | WorkspaceError> =>
  call(env, '5 seconds', (provider, signal) => provider.inspect(env, sandboxId, signal));

export const renewWorkspace = (env: ProviderEnv, sandboxId: string, ttlSeconds: number) =>
  call(env, '10 seconds', (provider, signal) => provider.renew(env, sandboxId, ttlSeconds, signal));

export const resumeWorkspace = (env: ProviderEnv, sandboxId: string, ttlSeconds: number) =>
  call(env, '30 seconds', (provider, signal) => provider.resume(env, sandboxId, ttlSeconds, signal));

export const deleteWorkspace = (env: ProviderEnv, sandboxId: string) =>
  call(env, '30 seconds', (provider, signal) => provider.delete(env, sandboxId, signal));

/** Inspects until the state leaves `starting`; after 30 inspections it gives up and reports the last state it saw. */
export async function waitForWorkspace(env: ProviderEnv, sandboxId: string): Promise<WorkspaceState | WorkspaceError> {
  for (let looks = 1; ; looks++) {
    const state = await inspectWorkspace(env, sandboxId);

    if (state !== 'starting' || looks === 30) return state;
    await Bun.sleep(2_000);
  }
}

/** A session's sandbox, by its workspace ID, and what the server can do in it. */
export type Sandbox = SandboxApi & {
  id: string;
  /** The absolute directory every command starts in, asked for once per sandbox. */
  root(): Promise<string>;
};

// Each sandbox's home folder by workspace ID. It never changes, and a replacement sandbox has an ID of its own.
const roots = new Map<string, Promise<string>>();

async function findRoot(api: SandboxApi): Promise<string> {
  const { path } = await api.info('.', AbortSignal.timeout(5000));

  if (!path.startsWith('/')) throw new Error('Sandbox did not return an absolute working directory');

  return path.replace(/(.)\/$/, '$1');
}

/** Reaches the sandbox a stored entry names, whose provider may not be the one configured now. */
export function openSandbox(
  env: ProviderKeys,
  { id, provider, sandboxId }: Pick<WorkspaceEntry, 'id' | 'provider' | 'sandboxId'>,
): Sandbox {
  const api = PROVIDERS[provider].open(env, sandboxId);

  return {
    ...api,
    id,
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

/** Where a path the model wrote is in a sandbox. Its home folder is the one that commands start in. */
export const sandboxPath = (root: string, path: string) => posix.resolve(root, path.replace(/^~(?=\/|$)/, '.'));

/** Where the server keeps a file of its own in a sandbox. */
export const platformPath = (root: string, name: string) => posix.join(root, '.cloud-swe', name);
