/**
 * Path: server/src/git/worktrees.ts
 * Used by: server/src/tools/subagents.ts.
 * Purpose: A subagent's Git worktree: its place outside every checkout, and the sandbox commands that create it from a checkout's HEAD and remove it.
 */

import { posix } from 'node:path';

import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';

import { runRemoteCommand, sandboxRoot, type ToolsEnv } from '../sandbox/remote.ts';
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
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  { repoPath, path, branch }: Worktree,
): Promise<WorktreeResult> {
  const root = await sandboxRoot(env, workspace);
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

  const { exitCode, stdout } = await runRemoteCommand(env, workspace, `{ ${script}\n} 2>&1`, undefined, 30_000);

  if (exitCode !== 0) return { ok: false, output: stdout.slice(-2000) };

  return { ok: true, dirty: stdout.includes(DIRTY) };
}

/**
 * Removes the worktree, and its branch when `deleteBranch`. Git refuses a worktree with uncommitted or untracked changes
 * unless `force`, which deletes them, so its refusal comes back as the output. Removing one already gone succeeds.
 */
export async function removeWorktree(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  { repoPath, path, branch }: Worktree,
  options: { deleteBranch: boolean; force: boolean },
): Promise<{ ok: true } | { ok: false; output: string }> {
  const root = await sandboxRoot(env, workspace);
  const repo = quote(posix.join(root, repoPath));
  const target = quote(posix.join(root, path));

  const script = [
    'set -e',
    `if [ -e ${target} ]; then git -C ${repo} worktree remove ${options.force ? '--force ' : ''}${target}; fi`,
    `git -C ${repo} worktree prune`,
    ...(options.deleteBranch
      ? [
          `if git -C ${repo} rev-parse -q --verify ${quote(`refs/heads/${branch}`)} >/dev/null; then git -C ${repo} branch -q -D ${quote(branch)}; fi`,
        ]
      : []),
  ].join('\n');

  const { exitCode, stdout } = await runRemoteCommand(env, workspace, `{ ${script}\n} 2>&1`, undefined, 30_000);

  return exitCode === 0 ? { ok: true } : { ok: false, output: stdout.slice(-2000) };
}
