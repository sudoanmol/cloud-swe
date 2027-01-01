import * as stylex from '@stylexjs/stylex';

import { color, ease, radius, screen } from '../tokens.stylex.ts';

const styles = stylex.create({
  any: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    borderColor: 'transparent',
    borderStyle: 'solid',
    borderWidth: 1,
    cursor: 'default',
    outlineColor: color.sky,
    outlineOffset: 2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    touchAction: 'manipulation',
    transitionDuration: '120ms',
    transitionProperty: 'background-color, color, opacity, transform',
    transitionTimingFunction: ease.out,
    userSelect: 'none',
    whiteSpace: 'nowrap',
  },
  medium: {
    gap: 7,
    height: 34,
    paddingInline: 13,
    borderRadius: radius.medium,
    fontSize: 13,
    fontWeight: 500,
    transform: { default: 'none', ':active:not(:disabled)': 'scale(0.97)' },
  },
  large: {
    gap: 9,
    height: 44,
    paddingInline: 18,
    borderRadius: 10,
    fontSize: 14,
    fontWeight: 500,
    transform: { default: 'none', ':active:not(:disabled)': 'scale(0.97)' },
  },
  icon: {
    position: 'relative',
    width: 32,
    height: 32,
    borderRadius: radius.medium,
    transform: { default: 'none', ':active:not(:disabled)': 'scale(0.95)' },
    // A finger needs more room than the button shows.
    '::after': { content: { default: 'none', [screen.phone]: '""' }, position: 'absolute', inset: '-6px -3px' },
  },
  solid: {
    backgroundColor: { default: color.solid, ':disabled': color.active },
    color: { default: color.onSolid, ':disabled': color.inkFaint },
    opacity: { default: 1, [screen.pointer]: { default: 1, ':hover:not(:disabled)': 0.88 } },
  },
  outline: {
    backgroundColor: { default: color.raised, [screen.pointer]: { default: color.raised, ':hover': color.side } },
    borderColor: color.lineStrong,
    color: { default: color.ink, ':disabled': color.inkFaint },
  },
  ghost: {
    backgroundColor: {
      default: 'transparent',
      ':active': color.active,
      [screen.pointer]: { default: 'transparent', ':hover': color.active },
    },
    color: { default: color.inkMuted, [screen.pointer]: { default: color.inkMuted, ':hover': color.ink } },
  },
  danger: {
    backgroundColor: 'transparent',
    borderColor: 'currentcolor',
    color: color.danger,
    opacity: { default: 1, [screen.pointer]: { default: 1, ':hover': 0.8 } },
  },
});

export type Look = { tone?: 'solid' | 'outline' | 'ghost' | 'danger'; size?: 'medium' | 'large' | 'icon' };

/** For a link that looks like a button. */
export const buttonLook = ({ tone = 'outline', size = 'medium' }: Look = {}) => [
  styles.any,
  styles[size],
  styles[tone],
];
