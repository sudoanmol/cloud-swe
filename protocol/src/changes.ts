/**
 * Path: protocol/src/changes.ts
 * Used by: the @cloud-swe/protocol/changes package export.
 * Purpose: What changed in one of the session's repositories, for a chosen scope, and the refs and recent commits a client picks a scope from.
 */

import { z } from 'zod';

import { RepoPath } from './git.ts';
import { Timestamp } from './primitives.ts';

export const CHANGES_LIMITS = {
  files: 1000,
  // Every file's patch together; past it a patch is cut and marked `patchTruncated`, and later ones are null.
  patchBytes: 2_000_000,
  refs: 500,
  commits: 50,
} as const;

// A branch, remote branch, tag or commit as Git names it: `main`, `origin/main`, `v1.2.0`, a SHA. Never an option.
export const GitRef = z
  .string()
  .max(250)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/)
  .refine((ref) => !ref.includes('..') && !ref.endsWith('/') && !ref.endsWith('.lock'));

export const CommitSha = z.string().regex(/^[0-9a-f]{7,64}$/);

/**
 * - `branch`: everything the session's checkout holds that `base` doesn't: commits since their merge base plus
 *   uncommitted and untracked files. Without `base`, the remote's default branch (`origin/HEAD`, such as `origin/main`).
 * - `uncommitted`: the working tree against the last commit, untracked files included.
 * - `commit`: one commit against its first parent.
 * Ignored files never count.
 */
export const ChangesScope = z.enum(['branch', 'uncommitted', 'commit']);

// GET /v1/sessions/:sessionId/changes. Without `repo`, the base repository. `patches=false` leaves every patch out,
// which is the cheap call for a summary such as "6 files +412 −37".
export const ChangesQuery = z
  .strictObject({
    repo: RepoPath.optional(),
    scope: ChangesScope.default('branch'),
    base: GitRef.optional(),
    commit: CommitSha.optional(),
    patches: z.stringbool().default(true),
  })
  .refine((query) => (query.scope === 'commit') === (query.commit !== undefined), {
    message: '`commit` is required with scope=commit, and only then',
  })
  .refine((query) => query.base === undefined || query.scope === 'branch', {
    message: '`base` only applies to scope=branch',
  });

export type ChangesQuery = z.output<typeof ChangesQuery>;

export const FileChangeStatus = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type_changed',
  'unmerged',
]);

export const FileChange = z.strictObject({
  path: z.string().min(1),
  // Where a renamed or copied file came from; null otherwise.
  oldPath: z.string().min(1).nullable(),
  status: FileChangeStatus,
  // Null for a binary file, whose lines aren't counted.
  added: z.int().nonnegative().nullable(),
  removed: z.int().nonnegative().nullable(),
  binary: z.boolean(),
  // The file's unified diff (from its `diff --git` line; two blocks for a file turned into a link or back). Null when
  // patches weren't asked for, past the byte limit, or for a path Git has to quote.
  patch: z.string().nullable(),
  patchTruncated: z.boolean(),
});

export type FileChange = z.infer<typeof FileChange>;

export const Changes = z.strictObject({
  repo: RepoPath,
  scope: ChangesScope,
  // What the scope compared against: for `branch` the base ref as asked or resolved (`origin/main`) and the merge base;
  // for `uncommitted` `HEAD`; for `commit` its first parent, or null for a root commit.
  base: z.strictObject({ ref: z.string().min(1).nullable(), sha: CommitSha }).nullable(),
  // The checkout's HEAD, or the commit for scope=commit. Null in a repository without commits.
  head: CommitSha.nullable(),
  files: z.array(FileChange).max(CHANGES_LIMITS.files),
  // Over every changed file the server read, also those past `files`; lines of binary files aren't counted. When
  // `truncated`, only a lower bound.
  totals: z.strictObject({
    files: z.int().nonnegative(),
    added: z.int().nonnegative(),
    removed: z.int().nonnegative(),
  }),
  // More than 1,000 changed files, more than 5,000 untracked files, more than 3 MB of Git's answer, or patches past
  // `patchBytes`: then one file's patch is cut (`patchTruncated`) and every later file's patch is null.
  truncated: z.boolean(),
});

export type Changes = z.infer<typeof Changes>;

// GET /v1/sessions/:sessionId/changes/refs. Without `repo`, the base repository.
export const RefsQuery = z.strictObject({ repo: RepoPath.optional() });

export const GitRefs = z.strictObject({
  repo: RepoPath,
  // The checked-out branch, or null on a detached HEAD; its commit, or null before the first commit.
  head: z.strictObject({ branch: z.string().min(1).nullable(), sha: CommitSha.nullable() }),
  // What scope=branch compares against without a `base`, such as `origin/main`; null when the remote names none.
  defaultBase: z.string().min(1).nullable(),
  // Local branches (`main`) and remote-tracking branches (`origin/main`), by name.
  refs: z
    .array(z.strictObject({ name: z.string().min(1), remote: z.boolean(), sha: CommitSha }))
    .max(CHANGES_LIMITS.refs),
  // The newest commits reachable from HEAD, newest first.
  commits: z
    .array(
      z.strictObject({
        sha: CommitSha,
        subject: z.string(),
        author: z.string(),
        committedAt: Timestamp,
      }),
    )
    .max(CHANGES_LIMITS.commits),
});

export type GitRefs = z.infer<typeof GitRefs>;
