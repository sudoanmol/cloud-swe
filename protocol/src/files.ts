/**
 * Path: protocol/src/files.ts
 * Used by: the @cloud-swe/protocol/files package export.
 * Purpose: The read-only file view of a session's sandbox: one directory at a time, a search of file names, and one file as text.
 */

import { z } from 'zod';

export const FILE_LIMITS = {
  // A directory lists at most this many entries; `truncated` says there were more.
  entries: 1000,
  // A search returns at most this many matches.
  matches: 200,
  query: 200,
  // A file larger than this is answered as `too_large`, without its text.
  textBytes: 1_048_576,
} as const;

/**
 * A path inside the sandbox's workspace, relative to its root: `src/index.ts`, or the empty string for the root itself.
 * No leading slash, no `.` or `..` segment and no empty segment, so it can never name anything outside the workspace.
 */
export const WorkspacePath = z
  .string()
  .max(4096)
  .refine(
    (path) => path === '' || path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'Path must be relative to the workspace, without . or .. segments',
  )
  .refine((path) => !/[\0\n]/.test(path), 'Path must not hold a NUL or a newline');

export const FileKind = z.enum(['file', 'directory', 'symlink', 'other']);

export const FileEntry = z.strictObject({
  // The last segment of `path`.
  name: z.string().min(1),
  path: WorkspacePath,
  kind: FileKind,
  // In bytes; a directory's own size as the file system reports it.
  size: z.int().nonnegative(),
});

export type FileEntry = z.infer<typeof FileEntry>;

// GET /v1/sessions/:sessionId/files?path= and GET …/files/content?path=
export const FilePathQuery = z.strictObject({ path: WorkspacePath.default('') });

// GET /v1/sessions/:sessionId/files/search?query=: names that hold the query, ignoring case.
export const FileSearchQuery = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(FILE_LIMITS.query)
    // No file name holds one, and a shell argument can't.
    .refine((query) => !query.includes('\0'), 'A search has no NUL character'),
});

/**
 * One directory's entries, directories first, then by name. Only that level: a tree expands by listing a child.
 * The server's own `.cloud-swe` directory at the root is never listed.
 */
export const DirectoryListing = z.strictObject({
  path: WorkspacePath,
  entries: z.array(FileEntry).max(FILE_LIMITS.entries),
  truncated: z.boolean(),
});

export type DirectoryListing = z.infer<typeof DirectoryListing>;

/**
 * Files and directories whose name holds the query, shortest path first. `.git` and `node_modules` directories are not
 * searched, nor is the server's `.cloud-swe` directory.
 */
export const FileSearchResult = z.strictObject({
  query: z.string(),
  matches: z.array(FileEntry).max(FILE_LIMITS.matches),
  truncated: z.boolean(),
});

export type FileSearchResult = z.infer<typeof FileSearchResult>;

/**
 * GET …/files/content. `text` is the whole file. `binary` is a file that isn't UTF-8 text (it holds a NUL byte or
 * isn't valid UTF-8); `too_large` is one over FILE_LIMITS.textBytes. Neither sends its bytes.
 */
export const FileContent = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'),
    path: WorkspacePath,
    size: z.int().nonnegative(),
    text: z.string(),
  }),
  z.strictObject({ kind: z.literal('binary'), path: WorkspacePath, size: z.int().nonnegative() }),
  z.strictObject({
    kind: z.literal('too_large'),
    path: WorkspacePath,
    size: z.int().nonnegative(),
    limit: z.int().positive(),
  }),
]);

export type FileContent = z.infer<typeof FileContent>;
