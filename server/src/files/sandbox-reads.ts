import { resyncSandbox } from '../environments/sync.ts';
import type { SessionStore } from '../harness/session-store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { failure, logFault, type Result } from '../lib/errors.ts';
import { isShortage, WORKSPACE_API_ERROR } from '../sandboxes/errors.ts';
import type { Sandbox } from '../sandboxes/index.ts';

/** Something the app reads from a running sandbox. */
export type SandboxRead = (sandbox: Sandbox, store: SessionStore) => Promise<Result<unknown>>;

/** Reads the checkout `path` names, or the base repository's without one. */
export async function inRepo<T>(
  store: SessionStore,
  path: string | undefined,
  read: (repo: string) => Promise<Result<T>>,
): Promise<Result<T>> {
  const { baseUrl } = store.repos();
  const repo = store.checkouts().find((each) => (path === undefined ? each.url === baseUrl : each.path === path));

  return repo ? read(repo.path) : failure('repo_not_found');
}

/**
 * One read, as client activity: a stopped sandbox is woken first, under the cap, and every read keeps it awake for the
 * idle TTL from then. A deleted sandbox is never replaced here. Each read is one command in the sandbox and keeps it
 * billed, so a client must not poll these.
 *
 * A wake after a long pause can find the GitHub token expired or a network secret deleted, and the processes it resumed
 * still use them, so the sandbox is synced alongside the read. A sync that fails never fails the read.
 */
export async function sandboxRead(host: ToolHost, read: SandboxRead): Promise<Result<unknown>> {
  const place = host.store.place();

  if (!place) return failure('sandbox_deleted');

  const done = await host.workspaces.whileActive(place.sessionId, place.workspaceId, async (sandbox) => {
    const synced = resyncSandbox(host).catch(() => undefined);

    try {
      return await read(sandbox, host.store);
    } catch (error) {
      logFault('Sandbox read failed', error, { chat: host.store.id });

      return failure('sandbox_unreachable');
    } finally {
      await synced;
    }
  });

  if (done.ok) return done.value;
  if (done.refused === 'limit') return failure('sandbox_limit_reached', { limit: host.env.MAX_SANDBOXES });
  if (isShortage(done.refused)) return failure(WORKSPACE_API_ERROR[done.refused]);

  return failure(done.refused === 'expired' ? 'sandbox_deleted' : 'sandbox_unreachable');
}
