// What the app sends, as `CodeViewerPayload.swift` and `CodeViewerSender` write it. A value the server left out is
// left out here too.
export interface DiffFile {
  path: string;
  added?: number;
  removed?: number;
  binary: boolean;
  patch?: string;
  patchTruncated: boolean;
}

export interface DiffPayload {
  files: DiffFile[];
  footer?: string;
}

export interface FilePayload {
  path: string;
  text: string;
  // The first and last marked line.
  highlight?: [number, number];
}

export interface Appearance {
  scheme: 'light' | 'dark';
  // The Dynamic Type size over the default one: 1 at Large.
  fontScale: number;
  wrap: boolean;
}
