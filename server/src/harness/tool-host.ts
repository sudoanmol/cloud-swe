import { posix } from 'node:path';

import type { Credentials } from '../account/credentials.ts';
import type { ModelLists } from '../account/model-lists.ts';
import type { Env } from '../env.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import type { Job } from '../lib/job.ts';
import type { Sandbox, Start } from '../sandboxes/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import { FileError, type WorkspaceState } from '../sandboxes/provider.ts';
import { readWorkspace } from '../sandboxes/store.ts';
import type { Services } from '../services.ts';
import type { SessionStore } from './session-store.ts';
import type { Transcript } from './store.ts';
import type { Threads } from './threads.ts';

export type ToolHost = {
  env: Env;
  store: SessionStore;
  transcript: Transcript;
  workspaces: Workspaces;
  credentials: Credentials;
  modelLists: ModelLists;
  mcp: Services['mcp'];
  threads: Threads;
  // Stops commands no tool call owns any more (commands/interrupt.ts).
  reconciler: Job;
  /** Puts what the person attached into the sandbox made for the chat `owner`. Throws only once the signal aborts. */
  placeAttachments: (owner: string, sandbox: Sandbox, signal: AbortSignal) => Promise<void>;
  /** Called once a tool has woken the sandbox, which has the keep-alive look after it at once. */
  woken: () => void;
};

/**
 * The sandbox the session works in, waited for while it is being made, and resumed if it was stopped. Throws the reason when it
 * can't run. A tool passes its abort signal, so a stopped run doesn't wait.
 */
export async function toolWorkspace(
  { store, workspaces, woken }: Pick<ToolHost, 'store' | 'workspaces' | 'woken'>,
  signal?: AbortSignal,
): Promise<Sandbox> {
  const place = store.place();

  if (!place) throw new Error('The session whose sandbox this one works in was deleted');
  const { sessionId, workspaceId } = place;
  const slept = readWorkspace(store.db, workspaceId)?.state === 'stopped';
  const sandbox = await workspaces.binding(sessionId, workspaceId, signal);
  if (slept) woken();

  return sandbox;
}

/** The same for a call that may open any file, which then finds those that came with the person's messages. */
export async function workspaceWithFiles(
  host: Pick<ToolHost, 'store' | 'workspaces' | 'placeAttachments' | 'woken'>,
  signal: AbortSignal,
): Promise<Sandbox> {
  const sandbox = await toolWorkspace(host, signal);
  const owner = host.store.place()?.sessionId;
  if (owner) await host.placeAttachments(owner, sandbox, signal);

  return sandbox;
}

/**
 * Where the session's commands and relative paths start. A subagent's worktree can be gone: removed by its parent, or lost
 * with a sandbox that was replaced. This throws then, for every call of the same answer, so nothing meant for it changes
 * its parent's checkout. From its next answer on the subagent starts in the home folder (`Guidance.due`).
 */
export async function startOf({ store }: Pick<ToolHost, 'store'>, sandbox: Sandbox): Promise<Start> {
  const home = await sandbox.root();
  const session = store.requireSession();

  if (!session.worktree) return { home, from: home };
  const from = posix.join(home, session.worktree.path);

  if (!session.worktree.isGone) {
    const info = await sandbox.info(from, timeoutSignal(5_000)).catch((error: unknown) => {
      if (error instanceof FileError && error.code === 'not_found') return undefined;
      throw new Error(`Your worktree ~/${session.worktree?.path} could not be looked at; try again`, { cause: error });
    });

    if (info?.kind === 'directory') return { home, from };
    store.saveSession({ ...store.requireSession(), worktree: { ...session.worktree, isGone: true } });
  }

  throw new Error(
    `Your worktree ~/${session.worktree.path} is gone, so nothing was done. From now on your commands and relative paths start in your home folder. A clone there is the checkout of the agent that made you: before you change files, ask that agent where to work.`,
  );
}

/** What the provider says of the sandbox the session works in. It goes with the chat it was made for. */
export async function sandboxState({
  store,
  workspaces,
}: Pick<ToolHost, 'store' | 'workspaces'>): Promise<WorkspaceState> {
  const place = store.place();

  return place ? workspaces.state(place.sessionId, place.workspaceId) : 'deleted';
}
