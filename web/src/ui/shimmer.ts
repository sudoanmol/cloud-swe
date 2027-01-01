import * as stylex from '@stylexjs/stylex';

import { color } from '../tokens.stylex.ts';

const STILL = '@media (prefers-reduced-motion: reduce)';
const pass = stylex.keyframes({ from: { backgroundPosition: '150% 0' }, to: { backgroundPosition: '-50% 0' } });

/** For words about what goes on right now: a light passes over them. */
export const shimmer = stylex.create({
  words: {
    backgroundClip: 'text',
    backgroundImage: `linear-gradient(90deg, ${color.inkMuted} 40%, ${color.ink} 50%, ${color.inkMuted} 60%)`,
    backgroundSize: '200% 100%',
    color: 'transparent',
    animationDuration: '2.2s',
    animationIterationCount: 'infinite',
    animationName: { default: pass, [STILL]: 'none' },
    animationTimingFunction: 'linear',
  },
});
