import type { SessionSummary } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';

import { color, radius, screen } from '../tokens.stylex.ts';
import { ago, useNow } from '../ui/time.ts';
import { statusOf } from './groups.ts';

const STILL = '@media (prefers-reduced-motion: reduce)';
const lit = stylex.keyframes({ '0%, 24%': { opacity: 1 }, '25%, 100%': { opacity: 0.25 } });

const styles = stylex.create({
  row: { position: 'relative', borderRadius: radius.medium },
  text: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    paddingBlock: { default: '7px 8px', [screen.phone]: '10px 11px' },
    paddingInline: 10,
    backgroundColor: {
      default: 'transparent',
      [screen.pointer]: { default: 'transparent', [stylex.when.ancestor(':hover')]: color.hover },
    },
    borderRadius: radius.medium,
  },
  under: { paddingInlineStart: 26 },
  first: { display: 'flex', alignItems: 'baseline', gap: 10 },
  title: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    fontSize: { default: 13, [screen.phone]: 15 },
    fontWeight: 450,
    lineHeight: { default: '18px', [screen.phone]: '21px' },
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  strong: { fontWeight: 550 },
  settled: { color: color.inkMuted },
  time: { flexShrink: 0, color: color.inkFaint, fontSize: 12, fontVariantNumeric: 'tabular-nums' },
  second: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    color: color.inkFaint,
    fontSize: { default: 12, [screen.phone]: 13 },
    lineHeight: { default: '16px', [screen.phone]: '18px' },
    whiteSpace: 'nowrap',
  },
  status: { flexShrink: 0, fontWeight: 500 },
  attention: { color: color.attention },
  working: { color: color.sky },
  danger: { color: color.danger },
  quiet: { color: color.inkMuted, fontWeight: 400 },
  repo: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
  dot: { flexShrink: 0, width: 6, height: 6, backgroundColor: 'currentcolor' },
  pixels: { display: 'grid', flexShrink: 0, gridTemplateColumns: '3px 3px', gap: 1, color: color.sky },
  pixel: {
    width: 3,
    height: 3,
    backgroundColor: 'currentcolor',
    animationDuration: '1s',
    animationIterationCount: 'infinite',
    animationName: { default: lit, [STILL]: 'none' },
    animationTimingFunction: 'steps(1)',
  },
  after: (seconds: number) => ({ animationDelay: `${seconds - 1}s` }),
  // Over the time, for who has a pointer or comes by keyboard.
  actions: {
    position: 'absolute',
    top: 0,
    right: 4,
    bottom: 0,
    display: { default: 'none', [screen.pointer]: 'flex' },
    alignItems: 'center',
    opacity: { default: 0, ':focus-within': 1, [stylex.when.ancestor(':hover')]: 1 },
  },
  covered: { opacity: { default: 1, [screen.pointer]: { default: 1, [stylex.when.ancestor(':hover')]: 0 } } },
});

/** Four pixels that light up in turn. */
function Pixels() {
  return (
    <span aria-hidden {...stylex.props(styles.pixels)}>
      {[0, 0.25, 0.75, 0.5].map((delay) => (
        <span key={delay} {...stylex.props(styles.pixel, styles.after(delay))} />
      ))}
    </span>
  );
}

/** What a chat is at, in a word or two. */
export function StatusText({ chat }: { chat: Pick<SessionSummary, 'run' | 'openRequests'> }) {
  const { text, tone } = statusOf(chat);

  return (
    <>
      {tone === 'working' && <Pixels />}
      {tone === 'attention' && <span aria-hidden {...stylex.props(styles.dot, styles.attention)} />}
      <span {...stylex.props(styles.status, styles[tone])}>{text}</span>
    </>
  );
}

type Props = { chat: SessionSummary; isUnder?: boolean; actions?: ReactNode };

/** One chat of the sidebar: what it is, how it stands and where it works. */
export function ChatRow({ chat, isUnder, actions }: Props) {
  const now = useNow();
  const isSettled = chat.settledAt !== null;

  return (
    <li {...stylex.props(styles.row, stylex.defaultMarker())}>
      <div {...stylex.props(styles.text, isUnder && styles.under)}>
        <span {...stylex.props(styles.first)}>
          <span {...stylex.props(styles.title, chat.openRequests > 0 && styles.strong, isSettled && styles.settled)}>
            {chat.title ?? 'New chat'}
          </span>
          <time dateTime={chat.updatedAt} {...stylex.props(styles.time, actions !== undefined && styles.covered)}>
            {ago(chat.updatedAt, now)}
          </time>
        </span>
        {!(isSettled && !chat.baseRepo) && (
          <span {...stylex.props(styles.second)}>
            {!isSettled && <StatusText chat={chat} />}
            {!isSettled && chat.baseRepo && <span aria-hidden>·</span>}
            {chat.baseRepo && <span {...stylex.props(styles.repo)}>{chat.baseRepo.name}</span>}
          </span>
        )}
      </div>
      {actions && <div {...stylex.props(styles.actions)}>{actions}</div>}
    </li>
  );
}
