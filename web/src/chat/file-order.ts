import type { FileChange } from '@cloud-swe/protocol/changes';
import { prepareFileTreeInput } from '@pierre/trees/input';

/** The files as the tree lists them, folders first, so that what is below each other there is so here too. */
export function inTreeOrder(files: readonly FileChange[]): readonly FileChange[] {
  const places = new Map(prepareFileTreeInput(files.map(({ path }) => path)).paths.map((path, at) => [path, at]));

  return files.toSorted((a, b) => (places.get(a.path) ?? 0) - (places.get(b.path) ?? 0));
}

/** Those that the tree can show: a path is a file or a folder there, and a folder can take a deleted file's. */
export const inTree = (files: readonly FileChange[]) =>
  files.filter(({ path, status }) => status !== 'deleted' || !files.some((other) => other.path.startsWith(`${path}/`)));
