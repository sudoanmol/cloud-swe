import * as stylex from '@stylexjs/stylex';

import { color, screen } from '../tokens.stylex.ts';

const DARK = '@media (prefers-color-scheme: dark)';

const styles = stylex.create({
  // iOS looks at nothing that is less high, and only at what is fixed.
  edge: {
    position: 'fixed',
    top: 0,
    left: 0,
    display: { default: 'none', [screen.phone]: 'block' },
    width: '100%',
    height: 12,
    pointerEvents: 'none',
  },
  page: { zIndex: 0, backgroundColor: color.ground },
  // The page with a dialog's shade over it.
  shaded: {
    zIndex: 2,
    backgroundColor: { default: '#adadad', [DARK]: '#0a0a0a' },
  },
  // The upper edge of the login's sky, as in shader.ts.
  sky: { backgroundColor: { default: '#4a94e4', [DARK]: '#070a17' } },
});

/**
 * Gives a phone's status bar the colour of what is below it. The app on an iPhone's home screen can't draw there, and
 * iOS takes the colour from what lies along the page's upper edge. It reads the head's `theme-color` only at the start.
 */
export function UpperEdge({ of }: { of: 'page' | 'shaded' | 'sky' }) {
  return <div {...stylex.props(styles.edge, styles[of])} />;
}
