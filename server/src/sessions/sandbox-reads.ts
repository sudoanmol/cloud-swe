/**
 * Path: server/src/sessions/sandbox-reads.ts
 * Used by: server/src/sessions/{routes,thread}.ts.
 * Purpose: The app's read-only looks into a session's sandbox, its files and its repositories' changes, each one client activity that wakes a sleeping sandbox under the cap.
 */

import type { ChangesQuery } from '@cloud-swe/protocol/changes';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';

import { failure, logFault, type Result } from '../errors.ts';
import { refreshGitAccessIfNeeded } from '../git/access.ts';
import { readChanges, readRefs } from '../git/changes.ts';
import { readRepos } from '../git/repos.ts';
import { refreshNetworkAccessIfNeeded } from '../sandbox/egress.ts';
import { listDirectory, readFileText, searchFiles } from '../sandbox/files.ts';
import { type ToolHost, withClientActivity } from '../sandbox/host.ts';
import { requireSession } from '../thread-store.ts';
import { sandboxLimitParams } from '../workspaces/settings.ts';

export type SandboxRead =
  | { kind: 'list'; path: string }
  | { kind: 'search'; query: string }
  | { kind: 'content'; path: string }
  | { kind: 'changes'; query: ChangesQuery }
  | { kind: 'refs'; repo: string | undefined };

/** Reads the checkout `path` names, or the base repository's without one. */
async function inRepo<T>(
  host: ToolHost,
  path: string | undefined,
  read: (repo: string) => Promise<Result<T>>,
): Promise<Result<T>> {
  const repos = await readRepos(host.storage);
  const repo = path === undefined ? repos.find((each) => each.base) : repos.find((each) => each.path === path);

  return repo ? read(repo.path) : failure('repo_not_found');
}

function run(host: ToolHost, workspace: WorkspaceRecord, read: SandboxRead): Promise<Result<unknown>> {
  switch (read.kind) {
    case 'list':
      return listDirectory(host.env, workspace, read.path);
    case 'search':
      return searchFiles(host.env, workspace, read.query);
    case 'content':
      return readFileText(host.env, workspace, read.path);
    case 'changes':
      return inRepo(host, read.query.repo, (repo) => readChanges(host.env, workspace, repo, read.query));
    case 'refs':
      return inRepo(host, read.repo, (repo) => readRefs(host.env, workspace, repo));
  }
}

/**
 * One read, as client activity: a stopped sandbox is woken first, under the cap, and every read keeps it awake for the
 * idle TTL from then. A deleted sandbox is never replaced here. Each read is one command in the sandbox and keeps it
 * billed, so a client must not poll these.
 *
 * A wake after a long pause can find the network and Git tokens expired, and the processes it resumed still use them,
 * so a token near expiry is renewed alongside the read. A renewal that fails never fails the read.
 */
export async function sandboxRead(host: ToolHost, read: SandboxRead): Promise<Result<unknown>> {
  const done = await withClientActivity(host, async (workspace) => {
    const renewed = Promise.all([refreshNetworkAccessIfNeeded(host), refreshGitAccessIfNeeded(host)]).catch(
      () => undefined,
    );

    try {
      return await run(host, workspace, read);
    } catch (error) {
      const session = await requireSession(host.storage);
      logFault('Sandbox read failed', error instanceof Error ? error : new Error('Unknown error'), session.id);

      return failure('sandbox_unreachable');
    } finally {
      await renewed;
    }
  });

  if (done.ok) return done.value;

  if (done.reason === 'limit') return failure('sandbox_limit_reached', sandboxLimitParams(host.env));

  return failure(done.reason === 'expired' ? 'sandbox_deleted' : 'sandbox_unreachable');
}
