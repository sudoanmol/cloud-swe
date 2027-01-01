import * as stylex from '@stylexjs/stylex';

import { color, font, pixelSize, radius, screen } from '../tokens.stylex.ts';

/** How the steps of the setup look. */
export const setup = stylex.create({
  title: {
    marginBlock: '22px 8px',
    fontFamily: font.pixel,
    fontSize: { default: pixelSize.large, [screen.phone]: pixelSize.whole },
    fontWeight: 400,
    lineHeight: { default: '40px', [screen.phone]: '32px' },
  },
  subtitle: { marginBottom: 26, color: color.inkMuted, fontSize: 15, lineHeight: '23px' },
  group: { marginBottom: 8, color: color.inkMuted, fontSize: 13, fontWeight: 500 },
  // On the clouds. In the settings the window around them is enough, so there they have neither edge nor inset.
  card: {
    '--inset': '16px',
    overflow: 'hidden',
    backgroundColor: color.raised,
    borderColor: color.lineStrong,
    borderRadius: radius.huge,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 1px 2px ${color.shadow}, 0 8px 24px -12px ${color.shadow}`,
  },
  row: {
    borderTopColor: color.line,
    borderTopStyle: 'solid',
    borderTopWidth: { default: 1, ':first-child': 0 },
  },
  line: {
    display: 'flex',
    alignItems: 'center',
    gap: 14,
    minHeight: 56,
    paddingBlock: 12,
    paddingInline: 'var(--inset, 0px)',
  },
  mark: { display: 'flex', flexShrink: 0, justifyContent: 'center', width: 20, color: color.ink },
  about: { flexGrow: 1, minWidth: 0 },
  name: { fontSize: 14, fontWeight: 500, lineHeight: '20px' },
  detail: { color: color.inkMuted, fontFamily: font.sans, fontSize: 13, lineHeight: '18px' },
  done: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 6,
    color: color.done,
    fontSize: 13,
    fontWeight: 500,
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    paddingBlock: '0 16px',
    paddingInline: {
      default: 'calc(34px + var(--inset, 0px)) var(--inset, 0px)',
      [screen.phone]: 'var(--inset, 0px)',
    },
  },
  form: { display: 'flex', gap: 8 },
  // As high as the field.
  beside: { height: 38 },
  problem: { marginBottom: 14 },
  actions: {
    display: 'flex',
    alignItems: { default: 'center', [screen.phone]: 'stretch' },
    flexDirection: { default: 'row', [screen.phone]: 'column' },
    justifyContent: 'space-between',
    gap: 14,
    marginTop: 20,
  },
  wide: { flexGrow: 1 },
  link: { color: { default: color.sky, ':hover': color.ink }, fontSize: 13, fontWeight: 500 },
});
