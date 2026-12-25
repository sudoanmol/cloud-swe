import {
  type CreateSessionRequest,
  DEFAULT_EFFORT,
  ModelChoice,
  type Session,
  SessionId,
  WorkspaceId,
} from '@cloud-swe/protocol';

import { configuredModel, fitsModel, nearestEffort } from '../account/models.ts';
import { readCommand } from '../commands/records.ts';
import { type StateDb, sameRequest } from '../db/state.ts';
import type { Env } from '../env.ts';
import { hasEnvironment } from '../environments/environments.ts';
import { initialRepos } from '../git/clone.ts';
import { type Base, saveBundle, startInCopy } from '../git/handover.ts';
import { subagentBranch } from '../git/repos.ts';
import { Inputs } from '../harness/inputs.ts';
import { taskFrom } from '../harness/said.ts';
import {
  SessionStore,
  type StoredRepo,
  type StoredRepos,
  SUBAGENT,
  WORKER,
  type Worktree,
} from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { adopt, allowSubagent, type Delegated, type NewTask, send, silenced, worktreeOf } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { isShortage } from '../sandboxes/errors.ts';
import { configuredProviders } from '../sandboxes/index.ts';
import { atCapacity, newCreation } from '../sandboxes/provision.ts';
import type { Blocked, Place } from '../sandboxes/room.ts';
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
  {
    title = null,
    repos,
    worktree = null,
  }: { title?: string | null; repos?: StoredRepos; worktree?: Worktree | null } = {},
) {
  const { repo, environment } = creation.request;

  const session = {
    id: creation.sessionId,
    // Until the conversation exists, which needs the session's row first.
    conversationId: 0,
    workspace: { id: creation.workspaceId },
    worktree,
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

/**
 * What a new subagent finds: the worktree it works in, or what its base repository begins with, and its sandbox when that
 * is a copy of its parent's.
 */
type Ground = { worktree?: Worktree; base?: Base; copy?: WorkspaceEntry };

/** What only a new subagent needs, from its parent's sandbox. */
type Prepare = {
  packBase: () => Promise<Base | undefined>;
  makeWorktree: () => Promise<Worktree>;
  dropWorktree: (worktree: Worktree) => Promise<void>;
};

/** The IDs a subagent has when its sandbox is made before its row, the same when the call runs again. */
const idsOf = (parent: string, operationId: string) => ({
  sessionId: SessionId.parse(deterministicUuid(`subagent:${parent}:${operationId}`)),
  workspaceId: WorkspaceId.parse(deterministicUuid(`copy:${parent}:${operationId}`)),
});

/** There certainly is no sandbox for a subagent, and why, in words for its parent. */
class NoSandbox extends Error {
  override readonly name = 'NoSandbox';
}

const NO_ROOM = {
  no_memory: 'the sandbox server has no memory for one now',
  no_machine: 'the sandbox service can start none now',
  no_starts: 'too few sandbox starts are left for now',
  too_many: 'the sandbox service allows no more at once',
  unavailable: 'the sandbox service does not answer',
} satisfies Record<Blocked, string>;

const noMore = (env: Env) => new NoSandbox(`no more than ${env.MAX_SANDBOXES} sandboxes may run at once`);

const isCloned = ({ cloning }: StoredRepo) => cloning === undefined;

/**
 * Copies the parent's sandbox for a subagent, with the base repository, whose clone is at `path`, on a branch of its
 * own. Throws `NoSandbox`, or another error when nobody knows whether there is one now.
 */
async function copyFor(
  { workspaces }: Services,
  above: SessionStore,
  { operationId, title, asking: { signal } }: NewTask,
  path: string,
): Promise<Required<Pick<Ground, 'base' | 'copy'>>> {
  const from = { sessionId: above.id, workspaceId: above.requireSession().workspace.id };
  const ids = idsOf(above.id, operationId);
  const others = above.repos().repos.flatMap((repo) => (isCloned(repo) && repo.path !== path ? [repo.path] : []));
  const branch = subagentBranch(title, ids.sessionId);
  let base: Base | undefined;
  let why = 'a copy of yours could not be made';

  // It must be awake to be copied.
  await workspaces.binding(from.sessionId, from.workspaceId, signal);

  const copy = await workspaces.copy(from, ids, {
    prepare: async (sandbox) => {
      base = await startInCopy(sandbox, { path, others, branch }).catch((error: unknown) => {
        if (error instanceof Error) why = error.message;
        throw error;
      });
    },
    signal,
  });

  if (typeof copy !== 'string' && base) return { base, copy };
  signal.throwIfAborted();

  if (copy === 'unknown')
    throw new Error("Nobody knows whether the subagent's sandbox was made, so it was not started. Try again later");

  throw new NoSandbox(isShortage(copy) ? NO_ROOM[copy] : why);
}

/** Throws when the agent may not make this subagent now. */
function allow(above: SessionStore, { hasOwnSandbox }: NewTask) {
  const { db, id } = above;
  const why = silenced({ store: above, inputs: new Inputs(db, id, new Transcript(db, id, () => [])) });

  if (why) throw new Error(why);
  if (!hasOwnSandbox) allowSubagent(db, id);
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

/** What a new subagent with a sandbox of its own finds in it. The clones of its parent's are in a copy. */
function groundRepos(above: SessionStore, { request, sessionId }: SessionCreation, title: string, ground: Ground) {
  const { base, copy } = ground;
  const { baseUrl, repos } = above.repos();
  const branch = subagentBranch(title, sessionId);
  const start = { branch, commit: base?.commit };

  if (!copy) return initialRepos(request.repo, start);

  const found = repos.filter(isCloned).map(({ url, path }) => ({ url, path, ...(url === baseUrl && { start }) }));

  return { baseUrl, repos: found };
}

/** Writes a subagent as one write: its creation, its row under its parent, what it starts from and its task. */
function writeSubagent({ db, env }: Services, above: SessionStore, task: NewTask, ground: Ground): Result<Admitted> {
  const { operationId, title, hasOwnSandbox, call } = task;
  const { worktree, base, copy } = ground;
  const parent = above.id;

  const created = admitCreation(db, env, requestFor(above, task), {
    provider: hasOwnSandbox ? (copy?.provider ?? env.WORKSPACE_BACKEND) : null,
    ids: copy && { sessionId: copy.sessionId, workspaceId: copy.id },
  });

  if (!created.ok) return created;
  // Looked at before as well, but much can happen while a sandbox is copied. This undoes the creation too.
  allow(above, task);
  const { creation } = created.value;
  const id = creation.sessionId;
  const store = new SessionStore(db, id);
  const repos = hasOwnSandbox ? groundRepos(above, creation, title, ground) : initialRepos(undefined);
  setUpSession({ store, transcript: new Transcript(db, id, () => []) }, creation, { title, repos, worktree });

  if (copy) {
    for (const [path, known] of Object.entries(above.guidance())) store.saveGuidance(path, known);
    adoptWorkspace(db, copy);
  }

  if (base?.bundle) saveBundle(db, id, base.bundle);
  adopt(db, id, parent, hasOwnSandbox ? WORKER : SUBAGENT);
  send(db, {
    operationId,
    from: parent,
    to: id,
    mode: 'followUp',
    said: taskFrom(db, parent, { ...task, copiedAt: copy?.provider }),
    call,
  });

  return created;
}

/** What a subagent with a sandbox of its own finds there. Throws `NoSandbox` when there certainly can be none now. */
async function ownGround(
  services: Services,
  above: SessionStore,
  task: NewTask,
  { packBase }: Pick<Prepare, 'packBase'>,
): Promise<Ground> {
  const { db, env, workspaces } = services;
  const { baseUrl, repos } = above.repos();

  if (!baseUrl)
    throw new Error(
      'A sandbox of its own needs a base repository to take its work from: clone one with `git_clone` first',
    );

  if (workspaces.copiesAt(above.requireSession().workspace.id)) {
    const clone = repos.find((repo) => repo.url === baseUrl && isCloned(repo));

    if (!clone)
      throw new Error(
        `Your clone of ${baseUrl} isn't there yet. Wait for it, or make it with \`git_clone\`, and try again`,
      );

    return copyFor(services, above, task, clone.path);
  }

  // Before the parent's sandbox is woken for it. The admission looks again.
  if (await workspaces.admit(() => atCapacity(db, env, env.WORKSPACE_BACKEND))) throw noMore(env);

  const shortage = workspaces.shortage();

  if (shortage) throw new NoSandbox(NO_ROOM[shortage]);

  return { base: await packBase() };
}

/**
 * Writes a subagent whose place is ready, and starts it. Gives the place back when there can be no subagent. Throws
 * `NoSandbox` when another chat took the last sandbox meanwhile.
 */
async function begin(
  services: Services,
  above: SessionStore,
  task: NewTask,
  ground: Ground,
  { dropWorktree }: Pick<Prepare, 'dropWorktree'>,
): Promise<Result<Delegated>> {
  const { db, env, workspaces, sessions } = services;
  const { copy, worktree } = ground;
  let admitted: Result<Admitted> | undefined;

  try {
    admitted = await workspaces.admit(() => db.transaction(() => writeSubagent(services, above, task, ground)));
  } finally {
    // It has no row, so nothing will use it.
    if (copy && !admitted?.ok) await workspaces.discard(copy);
    if (worktree && !admitted?.ok) await dropWorktree(worktree);
  }

  if (admitted.ok) return launch(sessions, admitted.value.creation);
  if (admitted.code === 'sandbox_limit_reached') throw noMore(env);

  return admitted;
}

/** What a parent is told of a subagent that works in a worktree because there was no sandbox for it. */
const insteadOf = (why?: string) =>
  `It works in a worktree in your sandbox, because no sandbox of its own could be started${why ? `: ${why}` : ''}.`;

/**
 * Makes a subagent of `parent` with its task, or finds the one its operation ID already made. It is a session like any
 * other, and works in its parent's sandbox or in one of its own: a copy of its parent's where its provider makes copies,
 * and else a new one with a clone, under the same cap as a person's chat. When there certainly is no sandbox for it, it
 * works in a worktree in its parent's.
 */
export async function createSubagent(
  services: Services,
  parent: string,
  task: NewTask,
  prepare: Prepare,
): Promise<Result<Delegated>> {
  const { db, sessions } = services;
  const above = new SessionStore(db, parent);
  const made = readCreation(db, task.operationId);

  // The call runs again. What the subagent was made with may have changed since.
  if (made?.deleted) return failure('session_not_found');

  if (made) {
    const again = await launch(sessions, made.creation);
    const isInstead = task.hasOwnSandbox && worktreeOf(db, made.creation.sessionId) !== null;

    return again.ok && isInstead ? success({ ...again.value, instead: insteadOf() }) : again;
  }

  allow(above, task);
  let why: string | undefined;

  // A command of the call is the copy of its worktree: before a restart it had found that there is no sandbox.
  if (task.hasOwnSandbox && !readCommand(above, task.asking.ref)) {
    try {
      return await begin(services, above, task, await ownGround(services, above, task, prepare), prepare);
    } catch (error) {
      if (!(error instanceof NoSandbox)) throw error;
      why = error.message;
    }
  }

  if (!task.hasOwnSandbox && !task.hasWorktree) return begin(services, above, task, {}, prepare);
  const beside = { ...task, hasOwnSandbox: false, hasWorktree: true };

  try {
    allow(above, beside);
    const begun = await begin(services, above, beside, { worktree: await prepare.makeWorktree() }, prepare);

    return begun.ok && task.hasOwnSandbox ? success({ ...begun.value, instead: insteadOf(why) }) : begun;
  } catch (error) {
    if (!why || !(error instanceof Error) || task.asking.signal.aborted) throw error;

    throw new Error(`No sandbox could be started for it: ${why}. Nor can it work in yours. ${error.message}`, {
      cause: error,
    });
  }
}

/** Sees to it that a subagent has its sandbox and its task. */
async function launch(sessions: Services['sessions'], creation: SessionCreation): Promise<Result<Delegated>> {
  const started = await sessions.initialize(creation);
  sessions.arrived(creation.sessionId);

  return started.ok ? success({ id: creation.sessionId }) : started;
}
