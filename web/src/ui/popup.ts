// How everything that opens over the page looks: a menu, a picker, a dialog.

import * as stylex from '@stylexjs/stylex';

import { color, ease, radius, screen } from '../tokens.stylex.ts';

const COMING = ':is([data-starting-style])';
const GOING = ':is([data-ending-style])';
const STILL = '@media (prefers-reduced-motion: reduce)';

export const popup = stylex.create({
  place: { zIndex: 3, outline: 'none' },
  box: {
    display: 'flex',
    flexDirection: 'column',
    maxWidth: 'var(--available-width)',
    maxHeight: 'min(420px, var(--available-height))',
    overflow: 'hidden',
    backgroundColor: color.raised,
    borderColor: color.lineStrong,
    borderRadius: radius.large,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 12px 32px -8px ${color.shadow}, 0 2px 6px ${color.shadow}`,
    color: color.ink,
    opacity: { default: 1, [COMING]: 0, [GOING]: 0 },
    outline: 'none',
    transform: { default: 'none', [COMING]: { default: 'scale(0.97)', [STILL]: 'none' } },
    transformOrigin: 'var(--transform-origin)',
    transitionDuration: { default: '140ms', [GOING]: '90ms' },
    transitionProperty: 'opacity, transform',
    transitionTimingFunction: ease.out,
  },
  narrow: { width: 220 },
  wide: { width: 288 },
  asButton: { width: 'var(--anchor-width)' },
  list: { overflowY: 'auto', overscrollBehavior: 'contain', padding: 5, outline: 'none', scrollPaddingBlock: 5 },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: 9,
    minHeight: { default: 34, [screen.phone]: 42 },
    paddingInline: 9,
    backgroundColor: { default: 'transparent', ':is([data-highlighted])': color.active },
    borderRadius: radius.medium,
    color: color.ink,
    cursor: 'default',
    fontSize: 13,
    fontWeight: 450,
    outline: 'none',
    userSelect: 'none',
  },
  icon: { display: 'flex', flexShrink: 0, color: color.inkMuted },
  text: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  words: { paddingBlock: 6, whiteSpace: 'normal' },
  about: { display: 'block', color: color.inkMuted, fontSize: 12, fontWeight: 400, lineHeight: '16px' },
  hint: { flexShrink: 0, color: color.inkFaint, fontSize: 12, fontWeight: 400 },
  label: {
    paddingBlock: '9px 4px',
    paddingInline: 9,
    color: color.inkFaint,
    fontSize: 12,
    fontWeight: 500,
    userSelect: 'none',
  },
  line: { height: 1, marginBlock: 5, marginInline: 4, backgroundColor: color.line },
  // Under a list that scrolls, so it is always in reach.
  foot: { padding: 5, borderTopColor: color.line, borderTopStyle: 'solid', borderTopWidth: 1 },
  search: {
    flexShrink: 0,
    height: { default: 40, [screen.phone]: 46 },
    paddingInline: 14,
    borderBottomColor: color.line,
    borderBottomStyle: 'solid',
    borderBottomWidth: 1,
    // iOS zooms the page into a field with smaller text.
    fontSize: { default: 13, [screen.phone]: 16 },
    outline: 'none',
    '::placeholder': { color: color.inkFaint, opacity: 1 },
  },
  nothing: { paddingBlock: 14, paddingInline: 14, color: color.inkFaint, fontSize: 13 },
});
