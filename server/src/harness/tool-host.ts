import type { Credentials } from '../account/credentials.ts';
import type { Env } from '../env.ts';
import type { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import type { Services } from '../services.ts';
import type { SessionStore } from './session-store.ts';
import type { Transcript } from './store.ts';

export type ToolHost = {
  env: Env;
  store: SessionStore;
  transcript: Transcript;
  workspaces: Workspaces;
  credentials: Credentials;
  mcp: Services['mcp'];
  // Stops commands no tool call owns any more (commands/interrupt.ts).
  reconciler: Job;
};

/**
 * The session's sandbox, waited for while it is being made, and resumed if it was stopped. Throws the reason when it
 * can't run. A tool passes its abort signal, so a stopped run doesn't wait.
 */
export function toolWorkspace(
  { store, workspaces }: Pick<ToolHost, 'store' | 'workspaces'>,
  signal?: AbortSignal,
): Promise<Sandbox> {
  return workspaces.binding(store.id, store.requireSession().workspace.id, signal);
}
