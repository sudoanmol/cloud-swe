import { type CreateSessionRequest, DEFAULT_EFFORT, type Session } from '@cloud-swe/protocol';

import { configuredModel, fitsModel, nearestEffort } from '../account/models.ts';
import { type StateDb, sameRequest } from '../db/state.ts';
import type { Env } from '../env.ts';
import { hasEnvironment } from '../environments/environments.ts';
import { initialRepos } from '../git/clone.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { configuredProviders } from '../sandboxes/index.ts';
import { atCapacity, newCreation } from '../sandboxes/provision.ts';
import { readCreation, SessionCreation, writeCreation } from '../sandboxes/store.ts';
import type { Services } from '../services.ts';

type Admitted = { creation: SessionCreation; replay: boolean };

/** Records the creation's intent, or returns the one already recorded for its operation ID. Nothing runs in between. */
function admitCreation(db: StateDb, env: Env, request: CreateSessionRequest): Result<Admitted> {
  return db.transaction((): Result<Admitted> => {
    const stored = readCreation(db, request.operationId);

    if (stored) {
      const { creation, deleted } = stored;

      // A retry is the same body as first sent: leaving out a default the first request named is a different request.
      if (!sameRequest(creation.request, SessionCreation.shape.request.parse(request)))
        return failure('operation_conflict');

      // A retry never brings back a session deleted since.
      return deleted ? failure('session_not_found') : success({ creation, replay: true });
    }

    const { environment } = request;

    // Only a new session needs it: a retry or a replacement sandbox never depends on the environment still existing.
    if (environment && !hasEnvironment(db, environment)) return failure('unknown_environment');
    const { template = env.WORKSPACE_TEMPLATES[0] } = request;

    if (!env.WORKSPACE_TEMPLATES.includes(template)) return failure('unknown_template');
    const model = request.model ?? configuredModel(env.MODEL_ID);

    if (!fitsModel(model)) return failure('invalid_request');
    const effort = model.effort ?? nearestEffort(model, DEFAULT_EFFORT);

    // The only product limit. Workspaces.admit corrected the stored count against the provider first if it looked full.
    if (atCapacity(db, env, env.WORKSPACE_BACKEND))
      return failure('sandbox_limit_reached', { limit: env.MAX_SANDBOXES });

    // One that could never have a sandbox is refused.
    if (!configuredProviders(env).includes(env.WORKSPACE_BACKEND)) return failure('sandbox_not_configured');

    const creation = newCreation({ request, template, model: { ...model, effort } }, crypto.randomUUID());

    writeCreation(db, creation, env.WORKSPACE_BACKEND);

    return success({ creation, replay: false });
  });
}

/** Creates the session, or returns the one this operation ID already created. Its sandbox is made in the background. */
export async function createSession(
  { db, env, workspaces, sessions }: Services,
  request: CreateSessionRequest,
): Promise<Result<{ session: Session; replay: boolean }>> {
  const admitted = await workspaces.admit(() => admitCreation(db, env, request));

  if (!admitted.ok) return admitted;
  const { creation, replay } = admitted.value;
  const created = await sessions.initialize(creation);

  return created.ok ? success({ session: created.value, replay }) : created;
}

/** Writes a new session with its empty conversation and its repository, as one write. */
export function setUpSession({ store, transcript }: ToolHost, creation: SessionCreation) {
  const { repo, environment } = creation.request;

  const session = {
    id: creation.sessionId,
    // Until the conversation exists, which needs the session's row first.
    conversationId: 0,
    workspace: { id: creation.workspaceId },
    environment: environment ?? null,
    title: null,
    titleFrom: null,
    archivedAt: null,
    createdAt: creation.createdAt,
  };

  store.transaction(() => {
    store.createSession(session, initialRepos(repo));
    store.saveSession({ ...session, conversationId: transcript.createConversation(creation.model) });
  });
}
