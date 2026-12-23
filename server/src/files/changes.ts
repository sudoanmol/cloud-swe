import { Changes, CHANGES_LIMITS, type ChangesQuery, type FileChange, GitRefs } from '@cloud-swe/protocol/changes';

import { failure, type Result, success } from '../lib/errors.ts';
import { quote } from '../lib/text.ts';
import type { Sandbox } from '../sandboxes/index.ts';

const TIMEOUT_MS = 30_000;

// The most untracked files a working-tree scope looks at; past it the answer is marked truncated.
const UNTRACKED_LIMIT = 5000;

// The most bytes of Git's answer read back: the file records first, then the patches.
const OUTPUT_LIMIT = 3_000_000;

/**
 * Runs `parts` as one script in the checkout at `repo` and returns what each part printed. Before them, `g` is defined:
 * Git that takes no optional lock (so it never races the agent's own Git), never prompts, and runs no fsmonitor,
 * external diff or text conversion. Clean filters the repository configures still run when a working-tree file is
 * diffed, as for any `git diff`. Stops with `error repo` outside a work tree.
 */
async function inCheckout(sandbox: Sandbox, repo: string, parts: string[]) {
  const nonce = crypto.randomUUID().replaceAll('-', '');

  const script = [
    `cd -- ${quote(repo)} 2>/dev/null || { printf 'error\\trepo\\n'; exit 0; }`,
    'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0',
    'g() { git -c core.quotePath=false -c core.fsmonitor=false -c diff.external= -c diff.noprefix=false -c color.ui=false "$@"; }',
    '[ "$(g rev-parse --show-toplevel 2>/dev/null)" = "$PWD" ] || { printf \'error\\trepo\\n\'; exit 0; }',
    'head=$(g rev-parse -q --verify HEAD^{commit} 2>/dev/null || true)',
    // The empty tree in the repository's own hash, what a root commit or a repository without commits is compared with.
    'empty=$(g hash-object -t tree /dev/null)',
    parts.join(`\nprintf '\\n%s\\n' ${nonce}\n`),
  ].join('\n');

  const { stdout } = await sandbox.exec(script, TIMEOUT_MS);

  return stdout.split(`\n${nonce}\n`);
}

type Header = { failed?: 'repo_not_found' | 'ref_not_found'; fields: string[] };

/** A script's header line: its first field `ok`, or `error` and what wasn't found. */
function header(line: string): Header {
  const [status, ...fields] = line.trim().split('\t');

  if (status === 'error') return { failed: fields[0] === 'ref' ? 'ref_not_found' : 'repo_not_found', fields };

  if (status !== 'ok') throw new Error('Unexpected output from a Git read');

  return { fields };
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
      return 'ref=HEAD; from=${head:-$empty}; to=; worktree=1';
    case 'commit':
      return [
        `to=$(g rev-parse -q --verify ${quote(`${query.commit ?? ''}^{commit}`)} 2>/dev/null) || ${fail}`,
        'ref=; head=$to; from=$(g rev-parse -q --verify "$to^1" 2>/dev/null || echo "$empty"); worktree=',
      ].join('\n');
  }
}

/**
 * Prints `ok`, the ref, both sides, the empty tree, how many bytes Git's answer has and whether untracked files were
 * left out, then the answer itself in two parts: the raw records (`-z`), then the numstat records and, when asked, the
 * patches, all from one `git diff`, cut at `OUTPUT_LIMIT`. When the records alone pass it, both kinds are cut at the
 * same share: Git prints every raw record before the first numstat one, and a file needs both. Untracked files are shown
 * by intent-to-add entries in a copy of the index, so the checkout's own index is never written.
 */
function changesScript(query: ChangesQuery): string[] {
  return [
    [
      scopeScript(query),
      'tmp=$(mktemp -d); trap \'rm -rf "$tmp"\' EXIT; more=',
      'if [ -n "$worktree" ]; then',
      '  cp -- "$(g rev-parse --git-path index)" "$tmp/index" 2>/dev/null || true',
      '  export GIT_INDEX_FILE=$tmp/index',
      `  g ls-files -z --others --exclude-standard | head -z -n ${UNTRACKED_LIMIT + 1} > "$tmp/untracked"`,
      `  [ "$(tr -cd '\\000' < "$tmp/untracked" | wc -c)" -le ${UNTRACKED_LIMIT} ] || more=1`,
      `  head -z -n ${UNTRACKED_LIMIT} "$tmp/untracked" | xargs -0 -r git -c core.fsmonitor=false add -N -- 2>/dev/null`,
      'fi',
      // Explicit prefixes, since `diff.mnemonicPrefix` and `diff.srcPrefix` outrank `diff.noprefix=false`.
      `g diff -M --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ --raw --numstat -z ${query.patches ? '--patch ' : ''}"$from" $to > "$tmp/out"`,
      // A raw record is a header and a path, or two paths for a rename or a copy. An empty record ends the numstat ones.
      `raw=$(sed -nz '/^:/!q; / [RC][0-9]*$/N; N; p' "$tmp/out" | wc -c)`,
      `records=$(sed -nz '/^$/q; p' "$tmp/out" | wc -c)`,
      `kept=$raw; [ "$records" -le ${OUTPUT_LIMIT} ] || kept=$((${OUTPUT_LIMIT} * raw / records))`,
      'printf \'ok\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\' "$ref" "$from" "$head" "$empty" "$(wc -c < "$tmp/out")" "$more"',
    ].join('\n'),
    'head -c "$kept" "$tmp/out"',
    `tail -c +$((raw + 1)) "$tmp/out" | head -c $((${OUTPUT_LIMIT} - kept))`,
  ];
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

type Counted = Pick<FileChange, 'path' | 'oldPath' | 'status' | 'added' | 'removed'>;

/** Reads `-z` records one at a time; `undefined` once the output runs out, as when it was cut. */
function reader(output: string) {
  let at = 0;

  return {
    at: () => at,
    startsWith: (text: string) => output.startsWith(text, at),
    next: () => {
      const end = output.indexOf('\0', at);

      if (end === -1) return undefined;
      const token = output.slice(at, end);
      at = end + 1;

      return token;
    },
  };
}

/** The raw records' statuses and paths, up to one that was cut. */
function rawRecords(output: string): Pick<Counted, 'path' | 'oldPath' | 'status'>[] {
  const read = reader(output);
  const raw = [];

  while (read.startsWith(':')) {
    const letter = (read.next() ?? '').split(' ').at(-1)?.[0] ?? 'M';
    const paired = letter === 'R' || letter === 'C';
    const first = read.next();
    const second = paired ? read.next() : first;

    if (first === undefined || second === undefined) break;
    raw.push({ status: STATUS.get(letter) ?? 'modified', oldPath: paired ? first : null, path: second });
  }

  return raw;
}

/**
 * Pairs the raw records with the numstat records that start `output`, which come in the same order. Returns the files
 * with both, whether every raw record had one, and where the patches start.
 */
function parseRecords(raw: string, output: string) {
  const read = reader(output);
  const files: Counted[] = [];

  for (const record of rawRecords(raw)) {
    const [added = '-', removed = '-', path] = read.next()?.split('\t') ?? [];

    // A rename's numstat has an empty path followed by the old and new path.
    const whole = path !== undefined && (path !== '' || (read.next() !== undefined && read.next() !== undefined));

    if (!whole) return { files, complete: false, patchAt: output.length };
    const binary = added === '-';
    files.push({ ...record, added: binary ? null : Number(added), removed: binary ? null : Number(removed) });
  }

  // An empty record separates the patches from the records. Without one there are none, or the raw records were cut.
  return { files, complete: true, patchAt: read.startsWith('\0') ? read.at() + 1 : output.length };
}

const BLOCKS = new Map<FileChange['status'], number>([
  ['type_changed', 2],
  ['unmerged', 0],
]);

/**
 * Each file's part of the patches, by its place in `files`: one `diff --git` block per record, in the records' order,
 * except two for a type change (a deletion and a creation) and none for an unmerged path.
 */
function patchesOf(files: readonly Counted[], patch: string): string[] {
  const starts = [...patch.matchAll(/^diff --git /gm)].map(({ index }) => index);
  const blocks = starts.map((start, index) => patch.slice(start, starts[index + 1]));

  return files.map(({ status }) => blocks.splice(0, BLOCKS.get(status) ?? 1).join(''));
}

/** Changes in the checkout at `repo` (relative to the workspace) for `query`'s scope. */
export async function readChanges(sandbox: Sandbox, repo: string, query: ChangesQuery): Promise<Result<Changes>> {
  const [line = '', raw = '', body = ''] = await inCheckout(sandbox, repo, changesScript(query));
  const { failed, fields } = header(line);

  if (failed) return failure(failed);
  const [ref = '', from = '', head = '', empty = '', size = '0', more = ''] = fields;
  const records = parseRecords(raw, body);

  // Bytes, not characters: the script cut Git's answer by bytes, and the patch limit counts them.
  const patchBytes = new TextEncoder().encode(body.slice(records.patchAt));
  const cut = Number(size) > OUTPUT_LIMIT || patchBytes.byteLength > CHANGES_LIMITS.patchBytes;
  const kept = new TextDecoder().decode(patchBytes.slice(0, CHANGES_LIMITS.patchBytes));
  const patches = patchesOf(records.files, kept);
  const last = patches.findLastIndex(Boolean);

  const files = records.files.slice(0, CHANGES_LIMITS.files).map((file, index) => ({
    ...file,
    binary: file.added === null,
    patch: patches[index] || null,
    patchTruncated: query.patches && cut && index === last,
  }));

  const sum = (key: 'added' | 'removed') => records.files.reduce((total, file) => total + (file[key] ?? 0), 0);

  return success(
    Changes.parse({
      repo,
      scope: query.scope,
      base: from === empty ? null : { ref: ref || null, sha: from },
      head: head || null,
      files,
      totals: { files: records.files.length, added: sum('added'), removed: sum('removed') },
      truncated: cut || !records.complete || more === '1' || records.files.length > CHANGES_LIMITS.files,
    }),
  );
}

/**
 * The checkout's branch, local and remote branches, the remote's default branch and the newest commits. Local and
 * remote branches are read apart, so many local ones can't push every remote one out.
 */
export async function readRefs(sandbox: Sandbox, repo: string): Promise<Result<GitRefs>> {
  const refsOf = (kind: string) =>
    `g for-each-ref --count=${CHANGES_LIMITS.refs + 20} --format='%(refname:lstrip=2)%09%(objectname)' refs/${kind}`;

  const [line = '', locals = '', remotes = '', log = ''] = await inCheckout(sandbox, repo, [
    [
      'branch=$(g symbolic-ref -q --short HEAD 2>/dev/null || true)',
      'base=$(g symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)',
      'printf \'ok\\t%s\\t%s\\t%s\' "$branch" "$head" "$base"',
    ].join('\n'),
    refsOf('heads'),
    refsOf('remotes'),
    `[ -z "$head" ] || g log -n ${CHANGES_LIMITS.commits} --format='%H%x09%cI%x09%an%x09%s' HEAD`,
  ]);

  const { failed, fields } = header(line);

  if (failed) return failure(failed);
  const [branch = '', head = '', defaultBase = ''] = fields;

  const named = (text: string, remote: boolean) =>
    text.split('\n').flatMap((entry) => {
      const [name = '', sha = ''] = entry.split('\t');

      return name === '' || (remote && name.endsWith('/HEAD')) ? [] : [{ name, remote, sha }];
    });

  const remote = named(remotes, true);
  const local = named(locals, false);
  // Half the list for each kind, and what one kind leaves for the other.
  const localRoom = Math.max(CHANGES_LIMITS.refs - remote.length, CHANGES_LIMITS.refs / 2);
  const kept = local.slice(0, localRoom);

  const commits = log
    .split('\n')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [sha = '', committedAt = '', author = '', ...subject] = entry.split('\t');

      return { sha, committedAt: new Date(committedAt).toISOString(), author, subject: subject.join('\t') };
    });

  return success(
    GitRefs.parse({
      repo,
      head: { branch: branch || null, sha: head || null },
      defaultBase: defaultBase || null,
      refs: [...kept, ...remote.slice(0, CHANGES_LIMITS.refs - kept.length)],
      commits,
    }),
  );
}
