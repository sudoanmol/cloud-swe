/**
 * Path: server/src/sessions/sandbox-reads.ts
 * Used by: server/src/sessions/{routes,thread}.ts.
 * Purpose: The app's read-only looks into a running sandbox, its files and its repositories' changes, which never wake a sleeping one.
 */

import type { ChangesQuery } from '@cloud-swe/protocol/changes';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';

import { failure, logFault, type Result } from '../errors.ts';
import { readChanges, readRefs } from '../git/changes.ts';
import { readRepos } from '../git/repos.ts';
import { listDirectory, readFileText, searchFiles } from '../sandbox/files.ts';
import { runningWorkspace, type ToolHost } from '../sandbox/host.ts';
import { requireSession } from '../thread-store.ts';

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
 * One read, only while the provider says the sandbox runs: any other state is 409 (a message wakes it), and nothing here
 * wakes it, which could pass the sandbox cap. Each read is one command in the sandbox, whose connection pushes its sleep
 * deadline out, so a client must not poll these.
 */
export async function sandboxRead(host: ToolHost, read: SandboxRead): Promise<Result<unknown>> {
  const { state, workspace } = await runningWorkspace(host);

  if (state === 'unreachable') return failure('sandbox_unreachable');

  if (!workspace) return failure('sandbox_not_running');

  try {
    return await run(host, workspace, read);
  } catch (error) {
    const session = await requireSession(host.storage);
    logFault('Sandbox read failed', error instanceof Error ? error : new Error('Unknown error'), session.id);

    return failure('sandbox_unreachable');
  }
}
