import { type CreateSessionRequest, DEFAULT_EFFORT, ModelChoice, type Session } from '@cloud-swe/protocol';

import { configuredModel, fitsModel, nearestEffort } from '../account/models.ts';
import { type StateDb, sameRequest } from '../db/state.ts';
import type { Env } from '../env.ts';
import { hasEnvironment } from '../environments/environments.ts';
import { initialRepos } from '../git/clone.ts';
import { type Base, saveBundle } from '../git/handover.ts';
import { subagentBranch } from '../git/repos.ts';
import { Inputs } from '../harness/inputs.ts';
import { fromAgent } from '../harness/said.ts';
import { SessionStore, type StoredRepo } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { adopt, type Delegated, type NewTask, send, silenced } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { configuredProviders } from '../sandboxes/index.ts';
import { atCapacity, newCreation } from '../sandboxes/provision.ts';
import { readCreation, SessionCreation, sessionCreation, writeCreation } from '../sandboxes/store.ts';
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
export function setUpSession(
  { store, transcript }: Pick<ToolHost, 'store' | 'transcript'>,
  creation: SessionCreation,
  { title = null, start }: { title?: string | null; start?: StoredRepo['start'] } = {},
) {
  const { repo, environment } = creation.request;

  const session = {
    id: creation.sessionId,
    // Until the conversation exists, which needs the session's row first.
    conversationId: 0,
    workspace: { id: creation.workspaceId },
    environment: environment ?? null,
    title,
    titleFrom: null,
    archivedAt: null,
    createdAt: creation.createdAt,
  };

  store.transaction(() => {
    store.createSession(session, initialRepos(repo, start));
    store.saveSession({ ...session, conversationId: transcript.createConversation(creation.model) });
  });
}

/**
 * Makes a subagent of `parent` with its task, or finds the one its operation ID already made. It is a session like any
 * other, admitted under the same cap: its row, its place under its parent, its task and the commits it starts from are
 * one write. `packBase` gives those commits.
 */
export async function createSubagent(
  { db, env, workspaces, sessions }: Services,
  parent: string,
  { operationId, title, role, model, text, call }: NewTask,
  packBase: () => Promise<Base | undefined>,
): Promise<Result<Delegated>> {
  const above = new SessionStore(db, parent);
  const made = readCreation(db, operationId);

  // The call runs again. What the subagent was made with may have changed since.
  if (made) return made.deleted ? failure('session_not_found') : launch(db, sessions, made.creation);

  // Before the parent's sandbox is woken for it. The admission below looks again.
  if (await workspaces.admit(() => atCapacity(db, env, env.WORKSPACE_BACKEND)))
    return failure('sandbox_limit_reached', { limit: env.MAX_SANDBOXES });
  const packed = await packBase();

  const admitted = await workspaces.admit(() =>
    db.transaction(() => {
      const { environment } = above.requireSession();
      const url = above.repos().baseUrl;
      const from = sessionCreation(db, parent)?.request;
      // The branch is the one the person picked, and says nothing about another repository.
      const repo = from?.repo?.url === url ? from?.repo : url && { url };

      const created = admitCreation(db, env, {
        operationId,
        template: sessionCreation(db, parent)?.template,
        ...(environment && { environment }),
        ...(repo && { repo }),
        model: ModelChoice.parse(model()),
      });

      if (!created.ok) return created;
      const why = silenced({ store: above, inputs: new Inputs(db, parent, new Transcript(db, parent, () => [])) });

      // Undoes the creation too.
      if (why) throw new Error(why);
      const { creation } = created.value;
      const id = creation.sessionId;
      setUpSession({ store: new SessionStore(db, id), transcript: new Transcript(db, id, () => []) }, creation, {
        title,
        start: { branch: subagentBranch(title, id), commit: packed?.commit, isPartial: packed?.isPartial ?? false },
      });

      if (packed?.bundle) saveBundle(db, id, packed.bundle);
      adopt(db, id, parent, role);
      send(db, {
        operationId,
        from: parent,
        to: id,
        mode: 'followUp',
        said: fromAgent(db, parent, 'task', text),
        call,
      });

      return created;
    }),
  );

  return admitted.ok ? launch(db, sessions, admitted.value.creation) : admitted;
}

/** Sees to it that a subagent has its sandbox and its task. */
async function launch(
  db: StateDb,
  sessions: Services['sessions'],
  creation: SessionCreation,
): Promise<Result<Delegated>> {
  const { repos } = new SessionStore(db, creation.sessionId).repos();
  const isPartial = repos.some(({ start }) => start?.isPartial);
  const started = await sessions.initialize(creation);
  sessions.arrived(creation.sessionId);

  return started.ok ? success({ id: creation.sessionId, isPartial }) : started;
}
