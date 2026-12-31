import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';

import { color, font } from '../tokens.stylex.ts';

const styles = stylex.create({
  page: {
    display: 'grid',
    placeContent: 'center',
    justifyItems: 'center',
    gap: '0.75rem',
    minHeight: 'var(--screen)',
    color: color.text,
    fontFamily: font.sans,
  },
});

/** A whole page with a few words in the middle. */
export function Centered({ children }: { children: ReactNode }) {
  return <main {...stylex.props(styles.page)}>{children}</main>;
}
