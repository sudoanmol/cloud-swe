import type { Credentials } from '../account/credentials.ts';
import type { Env } from '../env.ts';
import type { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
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
  mcp: Services['mcp'];
  threads: Threads;
  // Stops commands no tool call owns any more (commands/interrupt.ts).
  reconciler: Job;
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

/** What the provider says of the sandbox the session works in. It goes with the chat it was made for. */
export async function sandboxState({
  store,
  workspaces,
}: Pick<ToolHost, 'store' | 'workspaces'>): Promise<WorkspaceState> {
  const place = store.place();

  return place ? workspaces.state(place.sessionId, place.workspaceId) : 'deleted';
}
