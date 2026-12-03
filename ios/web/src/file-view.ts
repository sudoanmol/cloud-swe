/**
 * Path: ios/web/src/file-view.ts
 * Used by: ios/web/src/main module
 * Purpose: The one CodeView item for a file shown whole.
 */

import type { CodeViewItem } from '@pierre/diffs';

import type { FilePayload } from './payload.ts';

export const FILE_ID = 'file';

export function fileItem(payload: FilePayload): CodeViewItem<undefined> {
  // A file's last line ends with a newline; the library would show an empty line after it.
  const contents = payload.text.endsWith('\n') ? payload.text.slice(0, -1) : payload.text;

  return { id: FILE_ID, type: 'file', file: { name: payload.path, contents, lang: payload.language ?? 'text' } };
}
