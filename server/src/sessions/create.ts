import {
  type CreateSessionRequest,
  DEFAULT_EFFORT,
  ModelChoice,
  type Session,
  SessionId,
  WorkspaceId,
} from '@cloud-swe/protocol';

import { configuredModel, fitsModel, nearestEffort } from '../account/models.ts';
import { type StateDb, sameRequest } from '../db/state.ts';
import type { Env } from '../env.ts';
import { hasEnvironment } from '../environments/environments.ts';
import { initialRepos } from '../git/clone.ts';
import { type Base, saveBundle, startInCopy } from '../git/handover.ts';
import { subagentBranch } from '../git/repos.ts';
import { Inputs } from '../harness/inputs.ts';
import { taskFrom } from '../harness/said.ts';
import { SessionStore, type StoredRepos } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { adopt, type Delegated, type NewTask, SCOUT, send, silenced, subagents } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { configuredProviders } from '../sandboxes/index.ts';
import { atCapacity, newCreation } from '../sandboxes/provision.ts';
import type { Place } from '../sandboxes/room.ts';
import {
  adoptWorkspace,
  readCreation,
  SessionCreation,
  sessionCreation,
  type WorkspaceEntry,
  type WorkspaceProvider,
  writeCreation,
} from '../sandboxes/store.ts';
import type { Services } from '../services.ts';

// How many of a chat's scouts may be at work at once. They take no sandbox, so no other limit holds them.
const MOST_SCOUTS = 8;

type Admitted = { creation: SessionCreation; replay: boolean };

/** Where a new session's sandbox will be, or null for one without. The IDs are given for one that is there already. */
type Placing = { provider: WorkspaceProvider | null; ids?: Place };

/** Records the creation's intent, or returns the one already recorded for its operation ID. Nothing runs in between. */
function admitCreation(
  db: StateDb,
  env: Env,
  request: CreateSessionRequest,
  { provider, ids }: Placing = { provider: env.WORKSPACE_BACKEND },
): Result<Admitted> {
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
    if (provider && atCapacity(db, env, provider))
      return failure('sandbox_limit_reached', { limit: env.MAX_SANDBOXES });

    // One that could never have a sandbox is refused.
    if (provider && !configuredProviders(env).includes(provider)) return failure('sandbox_not_configured');

    const intent = { request, template, model: { ...model, effort } };
    const creation = newCreation(intent, ids?.sessionId ?? crypto.randomUUID(), ids?.workspaceId);

    writeCreation(db, creation, provider);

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

/** Writes a new session with its empty conversation and its repositories, as one write. */
export function setUpSession(
  { store, transcript }: Pick<ToolHost, 'store' | 'transcript'>,
  creation: SessionCreation,
  { title = null, repos }: { title?: string | null; repos?: StoredRepos } = {},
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
    store.createSession(session, repos ?? initialRepos(repo));
    store.saveSession({ ...session, conversationId: transcript.createConversation(creation.model) });
  });
}

/** What a new subagent finds: the commit it starts from, and its sandbox when that is a copy of its parent's. */
type Ground = { base?: Base; copy?: WorkspaceEntry };

/** The IDs a subagent has when its sandbox is made before its row, the same when the call runs again. */
const idsOf = (parent: string, operationId: string) => ({
  sessionId: SessionId.parse(deterministicUuid(`subagent:${parent}:${operationId}`)),
  workspaceId: WorkspaceId.parse(deterministicUuid(`copy:${parent}:${operationId}`)),
});

/**
 * Copies the parent's sandbox for a subagent, on a branch of its own. Undefined where no copy can be made: Git can't clean
 * the repositories, say, or a stop of the server deleted the one an earlier try of the call made, whose ID is spent.
 */
async function copyFor(
  workspaces: Services['workspaces'],
  above: SessionStore,
  { operationId, title, signal }: NewTask,
  base: Base,
): Promise<Result<WorkspaceEntry> | undefined> {
  const from = { sessionId: above.id, workspaceId: above.requireSession().workspace.id };

  if (!workspaces.copiesAt(from.workspaceId)) return undefined;
  const ids = idsOf(above.id, operationId);

  const copy = await workspaces.copy(from, ids, {
    repositories: above.repos().repos.map(({ path }) => path),
    prepare: (sandbox) => startInCopy(sandbox, base, subagentBranch(title, ids.sessionId)),
    signal,
  });

  if (typeof copy !== 'string') return success(copy);
  // A new sandbox wouldn't have any either.
  if (copy === 'no_room') return failure('sandbox_no_room');
  signal.throwIfAborted();

  return undefined;
}

/** Throws when the agent may not make this subagent now. */
function allow(above: SessionStore, isAScout: boolean) {
  const { db, id } = above;
  const why = silenced({ store: above, inputs: new Inputs(db, id, new Transcript(db, id, () => [])) });

  if (why) throw new Error(why);
  const scouts = subagents(db, id).filter(({ role, owesReport }) => role === SCOUT && owesReport);

  if (isAScout && scouts.length >= MOST_SCOUTS)
    throw new Error(`${MOST_SCOUTS} subagents are reading in your sandbox already. Wait for a report first`);
}

/** What a subagent is created with: its parent's environment, template and base repository. */
function requestFor(above: SessionStore, { operationId, model }: NewTask): CreateSessionRequest {
  const { environment } = above.requireSession();
  const url = above.repos().baseUrl;
  const from = sessionCreation(above.db, above.id);
  // The branch is the one the person picked, and says nothing about another repository.
  const repo = from?.request.repo?.url === url ? from?.request.repo : url && { url };

  return {
    operationId,
    template: from?.template,
    ...(environment && { environment }),
    ...(repo && { repo }),
    model: ModelChoice.parse(model()),
  };
}

/** Writes a subagent as one write: its creation, its row under its parent, what it starts from and its task. */
function writeSubagent(
  { db, env }: Services,
  above: SessionStore,
  task: NewTask,
  { base, copy }: Ground,
): Result<Admitted> {
  const { operationId, title, isScout, call } = task;
  const parent = above.id;

  const created = admitCreation(db, env, requestFor(above, task), {
    provider: isScout ? null : (copy?.provider ?? env.WORKSPACE_BACKEND),
    ids: copy && { sessionId: copy.sessionId, workspaceId: copy.id },
  });

  if (!created.ok) return created;
  // Looked at before as well, but much can happen while a sandbox is copied. This undoes the creation too.
  allow(above, isScout);
  const { creation } = created.value;
  const id = creation.sessionId;
  const store = new SessionStore(db, id);
  // The clones of its parent's are in the sandbox it reads, or in its copy.
  const hasClones = isScout || copy !== undefined;
  const { baseUrl, repos } = above.repos();
  const start = { branch: subagentBranch(title, id), commit: base?.commit, isPartial: base?.isPartial ?? false };

  const found = repos
    .filter(({ cloning }) => cloning === undefined)
    .map(({ url, path }) => ({ url, path, ...(url === baseUrl && !isScout && { start }) }));

  setUpSession({ store, transcript: new Transcript(db, id, () => []) }, creation, {
    title,
    repos: hasClones ? { baseUrl, repos: found } : initialRepos(creation.request.repo, start),
  });

  if (hasClones) for (const [path, known] of Object.entries(above.guidance())) store.saveGuidance(path, known);
  if (copy) adoptWorkspace(db, copy);
  if (base?.bundle) saveBundle(db, id, base.bundle);
  adopt(db, id, parent, isScout ? SCOUT : 'worker');
  send(db, { operationId, from: parent, to: id, mode: 'followUp', said: taskFrom(db, parent, task), call });

  return created;
}

/**
 * Makes a subagent of `parent` with its task, or finds the one its operation ID already made. It is a session like any
 * other. A scout has no sandbox. Any other gets one under the same cap as a person's chat: a copy of its parent's where
 * its provider makes copies, and else a new one with a clone. `packBase` gives the commits it starts from.
 */
export async function createSubagent(
  services: Services,
  parent: string,
  task: NewTask,
  packBase: () => Promise<Base | undefined>,
): Promise<Result<Delegated>> {
  const { db, env, workspaces, sessions } = services;
  const above = new SessionStore(db, parent);
  const made = readCreation(db, task.operationId);

  // The call runs again. What the subagent was made with may have changed since.
  if (made) return made.deleted ? failure('session_not_found') : launch(db, sessions, made.creation);
  allow(above, task.isScout);
  const ground: Ground = {};

  if (!task.isScout) {
    const provider = workspaces.copiesAt(above.requireSession().workspace.id) ?? env.WORKSPACE_BACKEND;

    // Before the parent's sandbox is woken for it. The admission below looks again.
    if (await workspaces.admit(() => atCapacity(db, env, provider)))
      return failure('sandbox_limit_reached', { limit: env.MAX_SANDBOXES });
    ground.base = await packBase();
    const copied = ground.base && (await copyFor(workspaces, above, task, ground.base));

    if (copied && !copied.ok) return copied;
    ground.copy = copied?.value;
  }

  const { copy } = ground;
  let admitted: Result<Admitted> | undefined;

  try {
    admitted = await workspaces.admit(() => db.transaction(() => writeSubagent(services, above, task, ground)));
  } finally {
    // It has no row, so nothing will use it.
    if (copy && !admitted?.ok) await workspaces.discard(copy);
  }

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
