import * as stylex from '@stylexjs/stylex';

import { color } from '../tokens.stylex.ts';

const styles = stylex.create({
  lines: { display: 'flex', flexShrink: 0, gap: 5, fontSize: 12, fontVariantNumeric: 'tabular-nums' },
  added: { color: color.done },
  removed: { color: color.danger },
});

/** How many lines a change adds and removes. */
export function Lines({ added, removed }: { added: number; removed: number }) {
  return (
    <span {...stylex.props(styles.lines)}>
      {(added > 0 || removed === 0) && <span {...stylex.props(styles.added)}>+{added}</span>}
      {removed > 0 && <span {...stylex.props(styles.removed)}>−{removed}</span>}
    </span>
  );
}
