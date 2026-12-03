/**
 * Path: server/src/sandbox/files.ts
 * Used by: server/src/sessions/sandbox-reads.ts.
 * Purpose: The app's read-only file view of a running sandbox: one directory's entries, a search of names and one file's text, all confined to the workspace.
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
import { readRemoteBytes, runRemoteCommand, sandboxRoot, type ToolsEnv } from './remote.ts';

const TIMEOUT_MS = 15_000;

/**
 * Resolves `$target` (a path under the workspace) with every link followed into `$real`, and stops with `missing` when
 * it doesn't exist, leaves the workspace or lies in the server's own `.cloud-swe` directory. `$root` is the workspace.
 */
function resolve(root: string, path: string): string {
  return [
    `root=$(realpath -e -- ${quote(root)}) || { echo missing; exit 0; }`,
    `target="$root"/${quote(path)}`,
    `real=$(realpath -e -- "$target" 2>/dev/null) || { echo missing; exit 0; }`,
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
function entries(output: string, parent: string): FileEntry[] {
  return output.split('\0').flatMap((record) => {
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

/** Directories first, then by name. */
const byKindAndName = (a: FileEntry, b: FileEntry) =>
  Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name);

/** One directory's entries; `path_not_found` when `path` is no directory of the workspace. */
export async function listDirectory(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  path: string,
): Promise<Result<DirectoryListing>> {
  const script = [
    resolve(await sandboxRoot(env, workspace), path),
    '[ -d "$real" ] || { echo missing; exit 0; }',
    'echo ok',
    `find "$real" -mindepth 1 -maxdepth 1 ! -path "$root/.cloud-swe" -printf '%y\\t%s\\t%f\\0' | head -z -n ${FILE_LIMITS.entries + 1}`,
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);

  if (!stdout.startsWith('ok\n')) return failure('path_not_found');
  const found = entries(stdout.slice(3), path).toSorted(byKindAndName);

  return success(
    DirectoryListing.parse({
      path,
      entries: found.slice(0, FILE_LIMITS.entries),
      truncated: found.length > FILE_LIMITS.entries,
    }),
  );
}

// How many matches the search reads before it sorts them, shortest first.
const SEARCH_SCAN = 2000;

/** Files and directories whose name holds `query`, ignoring case, outside `.git`, `node_modules` and `.cloud-swe`. */
export async function searchFiles(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  query: string,
): Promise<Result<FileSearchResult>> {
  const pattern = `*${query.replace(/[*?[\]\\]/g, '\\$&')}*`;

  const script = [
    `cd -- ${quote(await sandboxRoot(env, workspace))} || exit 0`,
    `timeout 10 find . \\( -path ./.cloud-swe -o -name .git -o -name node_modules \\) -prune -o -iname ${quote(pattern)} -printf '%y\\t%s\\t%P\\0' | head -z -n ${SEARCH_SCAN}`,
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);

  const found = entries(stdout, '').toSorted((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));

  return success(
    FileSearchResult.parse({
      query,
      matches: found.slice(0, FILE_LIMITS.matches),
      truncated: found.length > FILE_LIMITS.matches,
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

/** One file's text, or what it is instead; `path_not_found` when `path` is no file of the workspace. */
export async function readFileText(
  env: ToolsEnv,
  workspace: WorkspaceRecord,
  path: string,
): Promise<Result<FileContent>> {
  const script = [
    resolve(await sandboxRoot(env, workspace), path),
    '[ -f "$real" ] || { echo missing; exit 0; }',
    'printf \'ok\\t%s\\t%s\' "$(stat -c %s -- "$real")" "$real"',
  ].join('\n');

  const { stdout } = await runRemoteCommand(env, workspace, script, undefined, TIMEOUT_MS);
  const [status, size = '', ...real] = stdout.split('\t');

  if (status !== 'ok') return failure('path_not_found');
  const bytes = Number(size);

  if (bytes > FILE_LIMITS.textBytes)
    return success(FileContent.parse({ kind: 'too_large', path, size: bytes, limit: FILE_LIMITS.textBytes }));

  // The resolved path, so a link swapped in after the check can't lead the read elsewhere.
  const content = await readRemoteBytes(env, workspace, real.join('\t'), AbortSignal.timeout(TIMEOUT_MS));
  const decoded = text(content);

  return success(
    FileContent.parse(
      decoded === undefined
        ? { kind: 'binary', path, size: content.byteLength }
        : { kind: 'text', path, size: content.byteLength, text: decoded },
    ),
  );
}
