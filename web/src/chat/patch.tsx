import { PatchDiff } from '@pierre/diffs/react';
import * as stylex from '@stylexjs/stylex';

import { color, font } from '../tokens.stylex.ts';

const styles = stylex.create({
  // It draws in a tree of its own, which these reach into.
  diff: {
    display: 'block',
    '--diffs-font-family': font.mono,
    '--diffs-font-size': '12px',
    '--diffs-line-height': '20px',
    '--diffs-bg-addition-override': color.added,
    '--diffs-bg-deletion-override': color.removed,
  },
  ground: { '--diffs-bg': color.ground },
  side: { '--diffs-bg': color.side },
});

const OPTIONS = {
  preferredHighlighter: 'highlights',
  theme: { light: 'pierre-light', dark: 'pierre-dark' },
  diffStyle: 'unified',
  disableFileHeader: true,
  hunkSeparators: 'simple',
  overflow: 'scroll',
} as const;

/** The change to one file, as Git writes it. */
export default function Patch({ patch, on }: { patch: string; on: 'ground' | 'side' }) {
  return <PatchDiff patch={patch} options={OPTIONS} {...stylex.props(styles.diff, styles[on])} />;
}
