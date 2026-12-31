import * as stylex from '@stylexjs/stylex';

import { color, font, radius, screen } from '../tokens.stylex.ts';

/** How a field to type in looks. */
export const field = stylex.create({
  box: {
    width: '100%',
    minWidth: 0,
    height: { default: 38, [screen.phone]: 44 },
    paddingInline: 12,
    backgroundColor: { default: color.raised, ':disabled': color.side },
    borderColor: { default: color.lineStrong, ':focus': color.sky, ':is([aria-invalid=true])': color.danger },
    borderRadius: radius.medium,
    borderStyle: 'solid',
    borderWidth: 1,
    color: { default: color.ink, ':disabled': color.inkMuted },
    // iOS zooms the page into a field with smaller text.
    fontSize: { default: 13, [screen.phone]: 16 },
    outline: 'none',
    '::placeholder': { color: color.inkFaint, opacity: 1 },
  },
  // In a list of rows: plain text until somebody is about to change it.
  quiet: {
    backgroundColor: 'transparent',
    borderColor: {
      default: 'transparent',
      ':focus': color.sky,
      ':is([aria-invalid=true])': color.danger,
      [screen.pointer]: {
        default: 'transparent',
        ':hover:enabled': color.lineStrong,
        ':focus': color.sky,
        ':is([aria-invalid=true])': color.danger,
      },
    },
  },
  mono: { fontFamily: font.mono, fontSize: { default: 12.5, [screen.phone]: 16 } },
  label: { fontSize: 13, fontWeight: 500 },
  note: { color: color.inkMuted, fontSize: 13, lineHeight: '18px' },
  error: { color: color.danger, fontSize: 13, lineHeight: '18px' },
});
