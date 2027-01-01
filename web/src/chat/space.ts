import * as stylex from '@stylexjs/stylex';

import type { Item } from './turns.ts';

const styles = stylex.create({
  close: { marginTop: 0 },
  apart: { marginTop: 12 },
  far: { marginTop: 18 },
  next: { marginTop: 30 },
});

const ROWS = new Set<Item['kind']>(['step', 'steps', 'news', 'work']);

/** How far an item is from the one before it. */
export function spaceOver(item: Item, before: Item | undefined) {
  if (!before) return styles.close;
  if (item.kind === 'said') return before.kind === 'said' ? styles.apart : styles.next;
  if (item.kind === 'compaction' || before.kind === 'compaction') return styles.next;
  if (before.kind === 'said') return styles.far;

  return ROWS.has(item.kind) && ROWS.has(before.kind) ? styles.close : styles.apart;
}
