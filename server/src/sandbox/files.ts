/**
 * Path: server/src/sandbox/files.ts
 * Used by: server/src/sessions/sandbox-reads.ts.
 * Purpose: The app's read-only file view of a running sandbox: one directory's entries, a search of names and one file's text, all confined to the workspace, each in one command.
 */

import {
  DirectoryListing,
  FILE_LIMITS,
  FileContent,
  type FileEntry,
  FileSearchResult,
  WorkspacePath,
} from '@cloud-swe/protocol/files';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';

import { failure, type Result, success } from '../errors.ts';
import { quote } from '../shell.ts';
import { runRemoteCommand, type ToolsEnv } from './remote.ts';

const TIMEOUT_MS = 15_000;

// How long a name search walks the workspace before it answers with what it found.
const SEARCH_SECONDS = 10;

// How many matches the search reads before it sorts them, shortest first.
const SEARCH_SCAN = 2000;

/**
 * Sets `$root` to the workspace, the directory every command starts in, and resolves `path` under it with every link
 * followed into `$real`. Stops with `missing` when it doesn't exist, leaves the workspace or lies in the server's own
 * `.cloud-swe` directory. Commands run as the sandbox's normal user, so a link swapped in after this check can reach
 * no more than the agent itself can read.
 */
function resolve(path: string): string {
  return [
    'root=$(pwd -P)',
    `real=$(realpath -e -- "$root"/${quote(path)} 2>/dev/null) || { echo missing; exit 0; }`,
    'case "$real" in "$root"|"$root"/*) ;; *) echo missing; exit 0;; esac',
    'case "$real/" in "$root"/.cloud-swe/*) echo missing; exit 0;; esac',
  ].join('\n');
}

const KINDS = new Map<string, FileEntry['kind']>([
  ['f', 'file'],
  ['d', 'directory'],
  ['l', 'symlink'],
]);

/** `find -printf '%y\t%s\t<name>\0'` records, as entries under `parent`. A name a path can't hold is left out. */
function entries(records: string[], parent: string): FileEntry[] {
  return records.flatMap((record) => {
    const [type = '', size = '', ...rest] = record.split('\t');
    const relative = rest.join('\t');
    const path = WorkspacePath.safeParse(parent === '' ? relative : `${parent}/${relative}`);

    if (relative === '' || !path.success) return [];

    return [
      {
        name: path.data.split('/').at(-1) ?? '',
        path: path.data,
        kind: KINDS.get(type) ?? 'other',
        size: Number(size),
      },
    ];
  });
}

// Ignoring case, then by code unit: the order `LC_ALL=C sort -f` gives the script.
const byCode = (a: string, b: string) => (a < b ? -1 : Number(a > b));
const byName = (a: string, b: string) => byCode(a.toUpperCase(), b.toUpperCase()) || byCode(a, b);

/** One directory's first entries by name, directories first; `path_not_found` when `path` is no directory. */
export async function listDirectory(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  path: string,
): Promise<Result<DirectoryListing>> {
  // Directories and the rest are listed apart, each sorted and cut, so the answer is the first entries by name.
  const list = (test: string) =>
    `find "$real" -mindepth 1 -maxdepth 1 ${test} ! -path "$root/.cloud-swe" -printf '%y\\t%s\\t%f\\0' | LC_ALL=C sort -z -f -t "$(printf '\\t')" -k3 | head -z -n ${FILE_LIMITS.entries + 1}`;

  const script = [
    resolve(path),
    '[ -d "$real" ] || { echo missing; exit 0; }',
    'echo ok',
    list('-type d'),
    list('! -type d'),
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);

  if (!stdout.startsWith('ok\n')) return failure('path_not_found');
  const found = entries(stdout.slice(3).split('\0'), path);
  const directories = found.filter((entry) => entry.kind === 'directory');
  const sorted = [...directories, ...found.filter((entry) => entry.kind !== 'directory')];

  return success(
    DirectoryListing.parse({
      path,
      entries: sorted.slice(0, FILE_LIMITS.entries),
      truncated: sorted.length > FILE_LIMITS.entries,
    }),
  );
}

/**
 * Files and directories whose name holds `query`, ignoring case, outside `.git`, `node_modules` and `.cloud-swe`. A walk
 * that runs out of time answers with what it found, marked truncated.
 */
export async function searchFiles(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  query: string,
): Promise<Result<FileSearchResult>> {
  const pattern = `*${query.replace(/[*?[\]\\]/g, '\\$&')}*`;

  // The last record is find's exit status: 124 when `timeout` stopped it.
  const script = [
    `timeout ${SEARCH_SECONDS} find . \\( -path ./.cloud-swe -o -name .git -o -name node_modules \\) -prune -o -iname ${quote(pattern)} -printf '%y\\t%s\\t%P\\0' | head -z -n ${SEARCH_SCAN}`,
    'printf \'status\\t%s\\0\' "${PIPESTATUS[0]}"',
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);
  const records = stdout.split('\0').filter((record) => record !== '');
  const timedOut = records.at(-1) === 'status\t124';

  const found = entries(records.slice(0, -1), '').toSorted(
    (a, b) => a.path.length - b.path.length || byName(a.path, b.path),
  );

  return success(
    FileSearchResult.parse({
      query,
      matches: found.slice(0, FILE_LIMITS.matches),
      truncated: timedOut || found.length > FILE_LIMITS.matches,
    }),
  );
}

/** Whether these bytes read as UTF-8 text: no NUL byte, and valid UTF-8. */
function text(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * One file's text, or what it is instead; `path_not_found` when `path` is no file of the workspace. The file is read in
 * the command that checks it, one byte past the limit, so whether it is too large is decided by what was read.
 */
export async function readFileText(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  path: string,
): Promise<Result<FileContent>> {
  const script = [
    resolve(path),
    '[ -f "$real" ] || { echo missing; exit 0; }',
    'printf \'ok\\t%s\\n\' "$(stat -c %s -- "$real")"',
    `head -c ${FILE_LIMITS.textBytes + 1} -- "$real" | base64 -w 0`,
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);
  const [header = '', encoded = ''] = stdout.split('\n');
  const [status, size = ''] = header.split('\t');

  if (status !== 'ok') return failure('path_not_found');
  const content = Uint8Array.from(atob(encoded.trim()), (char) => char.charCodeAt(0));

  if (content.byteLength > FILE_LIMITS.textBytes) {
    const bytes = Math.max(Number(size), content.byteLength);

    return success(FileContent.parse({ kind: 'too_large', path, size: bytes, limit: FILE_LIMITS.textBytes }));
  }

  const decoded = text(content);

  return success(
    FileContent.parse(
      decoded === undefined
        ? { kind: 'binary', path, size: content.byteLength }
        : { kind: 'text', path, size: content.byteLength, text: decoded },
    ),
  );
}
