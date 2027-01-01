import * as stylex from '@stylexjs/stylex';

import { color } from '../tokens.stylex.ts';

/** What looks out from behind the field a message is written in, and its rows. */
export const shelf = stylex.create({
  box: {
    marginInline: 14,
    overflow: 'hidden',
    backgroundColor: color.side,
    borderColor: color.line,
    borderRadius: '14px 14px 0 0',
    borderStyle: 'solid',
    borderWidth: '1px 1px 0',
  },
  row: { display: 'flex', alignItems: 'center', gap: 4, minHeight: 40, paddingInline: '16px 5px' },
  icon: { flexShrink: 0, marginInlineEnd: 6, color: color.inkFaint },
});
