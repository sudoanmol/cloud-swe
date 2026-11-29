/**
 * Path: server/src/git/worktrees.ts
 * Used by: server/src/tools/subagents.ts.
 * Purpose: A subagent's Git worktree: its place outside every checkout, and the sandbox command that creates it from a checkout's HEAD.
 */

import { posix } from 'node:path';

import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';

import type { ToolHost } from '../sandbox/host.ts';
import { runRemoteCommand, sandboxRoot } from '../sandbox/remote.ts';
import { quote } from '../shell.ts';

/** Where a subagent's worktree lives, relative to the sandbox root: outside every checkout. */
export const worktreePath = (name: string) => posix.join('.cloud-swe', 'worktrees', name);

// The checkout's uncommitted changes stay behind: the worktree starts from HEAD.
const DIRTY = 'cloud-swe:dirty';

export type Worktree = { repoPath: string; path: string; branch: string };

export type WorktreeResult = { ok: true; dirty: boolean } | { ok: false; output: string };

/**
 * Creates the worktree on a new branch from the checkout's HEAD. Idempotent: an existing worktree at the path is kept.
 * The clone's Git config, bot identity and commit hook live in its common Git directory, so the worktree shares them.
 * Every input is validated by the caller and quoted here.
 */
export async function createWorktree(
  host: ToolHost,
  workspace: WorkspaceRecord,
  { repoPath, path, branch }: Worktree,
): Promise<WorktreeResult> {
  const root = await sandboxRoot(host.env, workspace);
  const repo = quote(posix.join(root, repoPath));
  const target = quote(posix.join(root, path));

  const script = [
    'set -e',
    `if [ -n "$(git -C ${repo} status --porcelain)" ]; then echo ${DIRTY}; fi`,
    `if [ ! -e ${target}/.git ]; then`,
    `  mkdir -p -- "$(dirname -- ${target})"`,
    `  git -C ${repo} worktree add -q -b ${quote(branch)} ${target} HEAD`,
    'fi',
  ].join('\n');

  const { exitCode, stdout } = await runRemoteCommand(host.env, workspace, `{ ${script}\n} 2>&1`, undefined, 30_000);

  if (exitCode !== 0) return { ok: false, output: stdout.slice(-2000) };

  return { ok: true, dirty: stdout.includes(DIRTY) };
}
