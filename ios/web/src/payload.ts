/**
 * Path: ios/web/src/payload.ts
 * Used by: ios/web/src/{bridge,diff-list,file-view,main} modules
 * Purpose: The JSON the app sends the page, mirroring CodeViewerPayload.swift; the page reads it as data, never as markup.
 */

// One changed file as the server sends it, plus the language the app picked from its extension.
export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: string;
  added: number | null;
  removed: number | null;
  binary: boolean;
  patch: string | null;
  patchTruncated: boolean;
  language: string | null;
}

export interface DiffPayload {
  files: DiffFile[];
  footer: string | null;
  // Short notes the app shows in a file's header, in the app's words.
  notShown: string;
  cutShort: string;
  binary: string;
}

interface LineRange {
  start: number;
  end: number;
}

export interface FilePayload {
  path: string;
  text: string;
  language: string | null;
  highlight: LineRange | null;
  footer: string | null;
}

export interface Appearance {
  scheme: 'light' | 'dark';
  // The Dynamic Type size over the default one: 1 at Large.
  fontScale: number;
  wrap: boolean;
}
