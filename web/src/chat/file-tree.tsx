import type { FileChange } from '@cloud-swe/protocol/changes';
import type { GitStatus } from '@pierre/trees';
import { FileTree as Tree, useFileTree } from '@pierre/trees/react';
import * as stylex from '@stylexjs/stylex';
import type { MouseEvent } from 'react';

import { color, font } from '../tokens.stylex.ts';
import { useIsPhone } from '../ui/phone.ts';

const styles = stylex.create({
  // It draws in a tree of its own, which these reach into.
  tree: {
    display: 'block',
    height: '100%',
    '--trees-bg-override': 'transparent',
    '--trees-fg-override': color.ink,
    '--trees-fg-muted-override': color.inkMuted,
    '--trees-selected-bg-override': color.active,
    '--trees-selected-fg-override': color.ink,
    '--trees-bg-muted-override': color.hover,
    '--trees-focus-ring-color-override': color.sky,
    '--trees-font-family-override': font.sans,
    '--trees-font-size-override': '13px',
    // Names matter more than how deep they are: beside the changes there is little room.
    '--trees-level-gap-override': '4px',
    '--trees-padding-inline-override': '4px',
    '--trees-status-added-override': color.done,
    '--trees-status-modified-override': color.attention,
    '--trees-status-renamed-override': color.sky,
    '--trees-status-deleted-override': color.danger,
  },
});

const STATUS: Record<FileChange['status'], GitStatus> = {
  added: 'added',
  copied: 'added',
  modified: 'modified',
  type_changed: 'modified',
  unmerged: 'modified',
  renamed: 'renamed',
  deleted: 'deleted',
};

type Props = { files: readonly FileChange[]; onPick: (path: string) => void };

/** The changed files in their folders. It keeps the files it began with, so others need a `key` of their own. */
export function FileTree({ files, onPick }: Props) {
  const isPhone = useIsPhone();
  const paths = files.map(({ path }) => path);
  const { model } = useFileTree({
    paths,
    gitStatus: files.map(({ path, status }) => ({ path, status: STATUS[status] })),
    density: isPhone ? 'relaxed' : 'compact',
    flattenEmptyDirectories: true,
    initialExpansion: 'open',
  });

  // Not its selection, which says nothing when the same file is pressed again.
  const press = ({ nativeEvent }: MouseEvent) => {
    const row = nativeEvent.composedPath().find((one) => one instanceof HTMLElement && one.dataset.itemPath);
    const path = row instanceof HTMLElement ? row.dataset.itemPath : undefined;
    if (path && paths.includes(path)) onPick(path);
  };

  return <Tree model={model} aria-label="Changed files" onClick={press} {...stylex.props(styles.tree)} />;
}
