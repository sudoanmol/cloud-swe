import * as stylex from '@stylexjs/stylex';

import { color, ease, radius, screen } from '../tokens.stylex.ts';

export const pickerLook = stylex.create({
  button: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 7,
    minWidth: 0,
    height: { default: 30, [screen.phone]: 36 },
    paddingInline: '8px 7px',
    backgroundColor: {
      default: 'transparent',
      ':is([data-popup-open])': color.active,
      [screen.pointer]: { default: 'transparent', ':hover': color.active, ':is([data-popup-open])': color.active },
    },
    borderRadius: radius.medium,
    color: {
      default: color.inkMuted,
      ':is([data-popup-open])': color.ink,
      [screen.pointer]: { default: color.inkMuted, ':hover': color.ink, ':is([data-popup-open])': color.ink },
    },
    cursor: 'default',
    opacity: { default: 1, ':disabled': 0.6 },
    fontSize: 13,
    fontWeight: 500,
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    touchAction: 'manipulation',
    transitionDuration: '120ms',
    transitionProperty: 'background-color, color',
    transitionTimingFunction: ease.out,
    userSelect: 'none',
  },
  // Over the look of a button: as wide as what it is in, with its label.
  row: { gap: 10, width: '100%', height: 48, paddingInline: 10, color: color.ink, fontSize: 14 },
});
