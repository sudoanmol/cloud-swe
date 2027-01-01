import * as stylex from '@stylexjs/stylex';

import { color, font, radius, screen } from '../tokens.stylex.ts';

/** How a field to type in looks. */
export const field = stylex.create({
  box: {
    width: '100%',
    minWidth: 0,
    height: 38,
    paddingInline: 12,
    backgroundColor: { default: color.raised, ':disabled': color.side },
    borderColor: { default: color.lineStrong, ':focus': color.sky, ':is([aria-invalid=true])': color.danger },
    borderRadius: radius.medium,
    borderStyle: 'solid',
    borderWidth: 1,
    color: { default: color.ink, ':disabled': color.inkMuted },
    fontSize: 13,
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
  mono: { fontFamily: font.mono, fontSize: 12.5 },
  label: { fontSize: 13, fontWeight: 500 },
  note: { color: color.inkMuted, fontSize: 13, lineHeight: '18px' },
  error: { color: color.danger, fontSize: 13, lineHeight: '18px' },
});
