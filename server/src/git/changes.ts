/**
 * Path: server/src/git/changes.ts
 * Used by: server/src/sessions/sandbox-reads.ts.
 * Purpose: What changed in one of the session's checkouts for a scope (branch, uncommitted, one commit), and its refs and newest commits, read with Git in a running sandbox without changing the checkout.
 */

import { Changes, CHANGES_LIMITS, type ChangesQuery, type FileChange, GitRefs } from '@cloud-swe/protocol/changes';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';

import { failure, type Result, success } from '../errors.ts';
import { runRemoteCommand, sandboxRoot, type ToolsEnv } from '../sandbox/remote.ts';
import { quote } from '../shell.ts';

const TIMEOUT_MS = 30_000;

// Git's empty tree, what a root commit or a repository without commits is compared against.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Enters the checkout and defines `g`: Git that never takes an optional lock (so it doesn't race the agent's own Git),
 * never prompts and runs no external diff or text conversion. Stops with `error repo` outside a work tree.
 */
function enter(root: string, repo: string): string {
  return [
    `cd -- ${quote(root)}/${quote(repo)} 2>/dev/null || { printf 'error\\trepo\\n'; exit 0; }`,
    'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0',
    'g() { git -c core.quotePath=false -c diff.external= -c diff.noprefix=false -c color.ui=false "$@"; }',
    '[ "$(g rev-parse --show-toplevel 2>/dev/null)" = "$PWD" ] || { printf \'error\\trepo\\n\'; exit 0; }',
    'head=$(g rev-parse -q --verify HEAD^{commit} 2>/dev/null || true)',
  ].join('\n');
}

/**
 * Sets `from` (what the scope compares against), `ref` and `to` (empty for the working tree), and `worktree` when the
 * working tree is the new side. Refs and SHAs are schema-checked: they can't start with `-` or hold shell syntax.
 */
function scopeScript(query: ChangesQuery): string {
  const fail = "{ printf 'error\\tref\\n'; exit 0; }";

  switch (query.scope) {
    case 'branch':
      return [
        `ref=${quote(query.base ?? '')}`,
        '[ -n "$ref" ] || ref=$(g symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)',
        `[ -n "$ref" ] || ${fail}`,
        `base=$(g rev-parse -q --verify "$ref^{commit}" 2>/dev/null) || ${fail}`,
        'from=$base; [ -z "$head" ] || from=$(g merge-base "$base" HEAD 2>/dev/null) || from=$base',
        'to=; worktree=1',
      ].join('\n');
    case 'uncommitted':
      return `ref=HEAD; from=\${head:-${EMPTY_TREE}}; to=; worktree=1`;
    case 'commit':
      return [
        `to=$(g rev-parse -q --verify ${quote(`${query.commit ?? ''}^{commit}`)} 2>/dev/null) || ${fail}`,
        `ref=; head=$to; from=$(g rev-parse -q --verify "$to^1" 2>/dev/null || echo ${EMPTY_TREE}); worktree=`,
      ].join('\n');
  }
}

/**
 * The script prints `ok`, the ref, the old and new side, then the raw and numstat records (`-z`), then the patches,
 * each part after a line holding `nonce`. Untracked files are shown by an intent-to-add entry in a copy of the index,
 * so the checkout's own index is never written.
 */
function changesScript(root: string, query: ChangesQuery, nonce: string): string {
  const diff = 'g diff -M --no-ext-diff --no-textconv "$from" $to';

  return [
    enter(root, query.repo ?? ''),
    scopeScript(query),
    'if [ -n "$worktree" ]; then',
    '  index=$(mktemp); trap \'rm -f "$index"\' EXIT',
    '  cp -- "$(g rev-parse --git-path index)" "$index" 2>/dev/null || rm -f -- "$index"',
    '  export GIT_INDEX_FILE=$index',
    '  g ls-files -z --others --exclude-standard | xargs -0 -r git add -N -- 2>/dev/null',
    'fi',
    'printf \'ok\\t%s\\t%s\\t%s\\n\' "$ref" "$from" "$head"',
    `printf '%s\\n' ${nonce}`,
    `${diff} --raw --numstat -z`,
    `printf '\\n%s\\n' ${nonce}`,
    ...(query.patches ? [`${diff} --patch | head -c ${CHANGES_LIMITS.patchBytes + 1}`] : []),
  ].join('\n');
}

const STATUS = new Map<string, FileChange['status']>([
  ['A', 'added'],
  ['M', 'modified'],
  ['D', 'deleted'],
  ['R', 'renamed'],
  ['C', 'copied'],
  ['T', 'type_changed'],
  ['U', 'unmerged'],
]);

type Counted = {
  path: string;
  oldPath: string | null;
  status: FileChange['status'];
  added: number | null;
  removed: number | null;
};

/** The `--raw --numstat -z` records: every raw record, then a numstat record for each, in the same order. */
function parseRecords(output: string): Counted[] {
  const tokens = output.split('\0');
  const raw: Pick<Counted, 'path' | 'oldPath' | 'status'>[] = [];
  let at = 0;

  while (tokens[at]?.startsWith(':')) {
    const letter = (tokens[at] ?? '').split(' ').at(-1)?.[0] ?? 'M';
    const paired = letter === 'R' || letter === 'C';
    const first = tokens[at + 1] ?? '';
    raw.push({
      status: STATUS.get(letter) ?? 'modified',
      oldPath: paired ? first : null,
      path: paired ? (tokens[at + 2] ?? '') : first,
    });
    at += paired ? 3 : 2;
  }

  return raw.map((record) => {
    const [added = '-', removed = '-', path = ''] = (tokens[at] ?? '').split('\t');
    // A rename's numstat has an empty path followed by the old and new path.
    at += path === '' ? 3 : 1;
    const binary = added === '-';

    return { ...record, added: binary ? null : Number(added), removed: binary ? null : Number(removed) };
  });
}

/** The patch text split at each `diff --git` line, in the order Git printed the files. */
function splitPatches(patch: string): string[] {
  const starts = [...patch.matchAll(/^diff --git /gm)].map((match) => match.index);

  return starts.map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length));
}

/** Changes in the checkout at `repo` (relative to the workspace) for `query`'s scope. */
export async function readChanges(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  repo: string,
  query: ChangesQuery,
): Promise<Result<Changes>> {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const script = changesScript(await sandboxRoot(env, workspace), { ...query, repo }, nonce);
  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);
  const [header = '', records = '', patch = ''] = stdout.split(`\n${nonce}\n`);
  const [status, ref = '', from = '', head = ''] = header.trim().split('\t');

  if (status === 'error') return failure(ref === 'ref' ? 'ref_not_found' : 'repo_not_found');

  if (status !== 'ok') throw new Error('Unexpected output from the changes script');

  const counted = parseRecords(records);
  const cut = patch.length > CHANGES_LIMITS.patchBytes;
  const patches = splitPatches(cut ? patch.slice(0, CHANGES_LIMITS.patchBytes) : patch);

  const files = counted.slice(0, CHANGES_LIMITS.files).map((file, index) => ({
    ...file,
    binary: file.added === null,
    patch: query.patches ? (patches[index] ?? null) : null,
    patchTruncated: cut && index === patches.length - 1,
  }));

  const sum = (key: 'added' | 'removed') => counted.reduce((total, file) => total + (file[key] ?? 0), 0);

  return success(
    Changes.parse({
      repo,
      scope: query.scope,
      base: from === EMPTY_TREE ? null : { ref: ref || null, sha: from },
      head: head || null,
      files,
      totals: { files: counted.length, added: sum('added'), removed: sum('removed') },
      truncated: counted.length > CHANGES_LIMITS.files,
    }),
  );
}

/** The checkout's branch, local and remote branches, the remote's default branch and the newest commits. */
export async function readRefs(env: ToolsEnv, workspace: WorkspaceRecord, repo: string): Promise<Result<GitRefs>> {
  const nonce = crypto.randomUUID().replaceAll('-', '');

  const script = [
    enter(await sandboxRoot(env, workspace), repo),
    'branch=$(g symbolic-ref -q --short HEAD 2>/dev/null || true)',
    'base=$(g symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)',
    'printf \'ok\\t%s\\t%s\\t%s\\n\' "$branch" "$head" "$base"',
    `printf '%s\\n' ${nonce}`,
    `g for-each-ref --count=${CHANGES_LIMITS.refs + 20} --format='%(refname)%09%(objectname)' refs/heads refs/remotes`,
    `printf '%s\\n' ${nonce}`,
    `[ -z "$head" ] || g log -n ${CHANGES_LIMITS.commits} --format='%H%x09%cI%x09%an%x09%s' HEAD`,
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);
  const [header = '', refLines = '', logLines = ''] = stdout.split(`${nonce}\n`);
  const [status, branch = '', head = '', defaultBase = ''] = header.trim().split('\t');

  if (status === 'error') return failure('repo_not_found');

  if (status !== 'ok') throw new Error('Unexpected output from the refs script');

  const refs = refLines
    .split('\n')
    .flatMap((line) => {
      const [name = '', sha = ''] = line.split('\t');
      const remote = name.startsWith('refs/remotes/');
      const short = name.replace(/^refs\/(heads|remotes)\//, '');

      return name === '' || (remote && short.endsWith('/HEAD')) ? [] : [{ name: short, remote, sha }];
    })
    .slice(0, CHANGES_LIMITS.refs);

  const commits = logLines
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', committedAt = '', author = '', ...subject] = line.split('\t');

      return { sha, committedAt: new Date(committedAt).toISOString(), author, subject: subject.join('\t') };
    });

  return success(
    GitRefs.parse({
      repo,
      head: { branch: branch || null, sha: head || null },
      defaultBase: defaultBase || null,
      refs,
      commits,
    }),
  );
}
