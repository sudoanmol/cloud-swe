/**
 * Path: server/src/workspaces/index.ts
 * Used by: server/src/sessions/{create,workspace-lifecycle}.ts, server/src/workspaces/{lifecycle,provision,sweep}.ts.
 * Purpose: Provisions, lists and manages sandboxes, with Effect retries and deadlines, on E2B, or the Docker test double.
 */

import type { Session } from '@cloud-swe/protocol';
import type { SessionCreation } from '@cloud-swe/protocol/storage';
import { type Duration, Effect, Schedule } from 'effect';

import type { Env } from '../env.ts';
import {
  createDockerWorkspace,
  deleteDockerWorkspace,
  inspectDockerWorkspace,
  listDockerWorkspaces,
  renewDockerWorkspace,
  resumeDockerWorkspace,
} from './docker.ts';
import {
  createE2BSandbox,
  deleteE2BSandbox,
  findE2BSandbox,
  inspectE2BSandbox,
  listE2BSandboxes,
  renewE2BSandbox,
  resumeE2BSandbox,
} from './e2b.ts';
import { WorkspaceError, workspaceError } from './errors.ts';
import type { ListedSandbox } from './provider.ts';

type WorkspaceEnv = Pick<Env, 'WORKSPACE_BACKEND' | 'DOCKER_SANDBOX_URL' | 'DOCKER_SANDBOX_TOKEN' | 'E2B_API_KEY'>;

type WorkspaceState = Session['workspace']['state'];

const attempt = <A>(timeout: Duration.Input, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise(run).pipe(Effect.timeout(timeout), Effect.mapError(workspaceError));

const BACKENDS = {
  docker: {
    // The Docker double's create is idempotent itself, so there is nothing to recover.
    recover: () => Effect.succeed(null),
    create: (env: WorkspaceEnv, creation: SessionCreation, installationId: string) =>
      attempt('5 seconds', (signal) => createDockerWorkspace(env, creation.workspaceId, installationId, signal)),
    list: listDockerWorkspaces,
    inspect: inspectDockerWorkspace,
    renew: renewDockerWorkspace,
    resume: resumeDockerWorkspace,
    delete: deleteDockerWorkspace,
  },
  e2b: {
    recover: (env: WorkspaceEnv, creation: SessionCreation) =>
      attempt('5 seconds', (signal) => findE2BSandbox(env, creation, signal)),
    create: createE2BSandbox,
    list: listE2BSandboxes,
    inspect: inspectE2BSandbox,
    renew: renewE2BSandbox,
    resume: resumeE2BSandbox,
    delete: deleteE2BSandbox,
  },
};

function backend(env: WorkspaceEnv) {
  // The binding is an unchecked string at runtime, so an unset or mistyped one fails closed here.
  return Object.hasOwn(BACKENDS, env.WORKSPACE_BACKEND)
    ? Effect.succeed(BACKENDS[env.WORKSPACE_BACKEND])
    : Effect.fail(new WorkspaceError({ reason: 'configuration' }));
}

/** One call to the configured provider, within `timeout`. */
const call = <A>(
  env: WorkspaceEnv,
  timeout: Duration.Input,
  run: (provider: (typeof BACKENDS)[keyof typeof BACKENDS], signal: AbortSignal) => Promise<A>,
) => Effect.flatMap(backend(env), (provider) => attempt(timeout, (signal) => run(provider, signal)));

/**
 * Recover a lost create receipt before dispatching another create: E2B has no idempotency key. The sandbox is stamped
 * with `installationId`, this installation's own ID, which is all the orphan sweep ever lists by.
 */
export function recoverOrProvisionWorkspace(
  env: WorkspaceEnv,
  creation: SessionCreation,
  installationId: string,
): Effect.Effect<string, WorkspaceError> {
  return Effect.gen(function* () {
    const { recover, create } = yield* backend(env);

    return (yield* recover(env, creation)) ?? (yield* create(env, creation, installationId));
  });
}

export function provisionWorkspace(
  env: WorkspaceEnv,
  creation: SessionCreation,
  installationId: string,
): Effect.Effect<string, WorkspaceError> {
  return Effect.flatMap(backend(env), ({ create }) => create(env, creation, installationId));
}

/**
 * Every sandbox stamped with this installation's ID, across all pages, or a failure: never part of the list. The stamp is
 * checked here as well, so a provider that ignored the filter can't hand the sweep another installation's sandboxes.
 */
export const listSandboxes = (
  env: WorkspaceEnv,
  installationId: string,
): Effect.Effect<ListedSandbox[], WorkspaceError> =>
  call(env, '30 seconds', async ({ list }, signal) =>
    // A start time that doesn't parse can't be shown old enough, so that sandbox is left alone.
    (await list(env, installationId, signal)).filter(
      (sandbox) => sandbox.installationId === installationId && Number.isFinite(sandbox.startedAt),
    ),
  );

export const inspectWorkspace = (env: WorkspaceEnv, sandboxId: string): Effect.Effect<WorkspaceState, WorkspaceError> =>
  call(env, '5 seconds', ({ inspect }, signal) => inspect(env, sandboxId, signal));

/** Sets the sandbox's auto-stop deadline to now + ttlSeconds. */
export const renewWorkspace = (env: WorkspaceEnv, sandboxId: string, ttlSeconds: number) =>
  call(env, '10 seconds', ({ renew }, signal) => renew(env, sandboxId, ttlSeconds, signal));

/** Starts a stopped sandbox with a fresh deadline. Fails with `expired` when it is gone. */
export const resumeWorkspace = (env: WorkspaceEnv, sandboxId: string, ttlSeconds: number) =>
  call(env, '30 seconds', ({ resume }, signal) => resume(env, sandboxId, ttlSeconds, signal));

/** Irreversible; the sandbox and its disk are gone. */
export const deleteWorkspace = (env: WorkspaceEnv, sandboxId: string) =>
  call(env, '30 seconds', (provider, signal) => provider.delete(env, sandboxId, signal));

/** Runs a workspace Effect to its value, or to its WorkspaceError instead of throwing. */
export const settle = <Value>(effect: Effect.Effect<Value, WorkspaceError>): Promise<Value | WorkspaceError> =>
  Effect.runPromise(effect.pipe(Effect.orElseSucceed((error) => error)));

/** Inspects until the state leaves `starting`; after 30 inspections it gives up and reports the last state it saw. */
export function waitForWorkspace(env: WorkspaceEnv, sandboxId: string): Effect.Effect<WorkspaceState, WorkspaceError> {
  return inspectWorkspace(env, sandboxId).pipe(
    Effect.repeat({ times: 29, schedule: Schedule.spaced('2 seconds'), while: (state) => state === 'starting' }),
    Effect.timeout('1 minute'),
    Effect.mapError(workspaceError),
  );
}
