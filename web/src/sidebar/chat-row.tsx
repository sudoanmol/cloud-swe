import type { SessionSummary } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { Link, useMatch } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { repoName } from '../data/repo-name.ts';
import { color, radius, screen } from '../tokens.stylex.ts';
import { ago, useNow } from '../ui/time.ts';
import { statusOf } from './groups.ts';

const styles = stylex.create({
  row: { position: 'relative', borderRadius: radius.medium },
  text: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    paddingBlock: '7px 8px',
    paddingInline: 10,
    backgroundColor: {
      default: 'transparent',
      [screen.pointer]: { default: 'transparent', [stylex.when.ancestor(':hover')]: color.hover },
    },
    borderRadius: radius.medium,
    cursor: 'default',
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    userSelect: 'none',
  },
  // The chat that is shown beside the list.
  current: { backgroundColor: color.active },
  under: { paddingInlineStart: 26 },
  first: { display: 'flex', alignItems: 'baseline', gap: 10 },
  title: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    fontSize: 13,
    fontWeight: 450,
    lineHeight: '18px',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  strong: { fontWeight: 550 },
  settled: { color: color.inkMuted },
  time: { flexShrink: 0, color: color.inkFaint, fontSize: 12, fontVariantNumeric: 'tabular-nums' },
  second: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
    color: color.inkFaint,
    fontSize: 12,
    lineHeight: '16px',
    whiteSpace: 'nowrap',
  },
  status: { flexShrink: 0, fontWeight: 500 },
  attention: { color: color.attention },
  working: { color: color.sky },
  danger: { color: color.danger },
  quiet: { color: color.inkMuted, fontWeight: 400 },
  repo: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
  // Over the time, for who has a pointer or comes by keyboard.
  actions: {
    position: 'absolute',
    top: 0,
    right: 4,
    bottom: 0,
    display: { default: 'none', [screen.pointer]: 'flex' },
    alignItems: 'center',
    opacity: { default: 0, [stylex.when.ancestor(':has(:focus-visible)')]: 1, [stylex.when.ancestor(':hover')]: 1 },
  },
  covered: {
    opacity: {
      default: 1,
      [screen.pointer]: {
        default: 1,
        [stylex.when.ancestor(':hover')]: 0,
        [stylex.when.ancestor(':has(:focus-visible)')]: 0,
      },
    },
  },
  // The words end softly before the buttons.
  fades: (mask: string) => ({
    maskImage: {
      default: 'none',
      [screen.pointer]: {
        default: 'none',
        [stylex.when.ancestor(':hover')]: mask,
        [stylex.when.ancestor(':has(:focus-visible)')]: mask,
      },
    },
  }),
});

/** Hides what is under so many buttons, each of them 32 wide. */
const maskOf = (buttons: number) =>
  `linear-gradient(to left, transparent ${buttons * 32 - 6}px, black ${buttons * 32 + 26}px)`;

/** What a chat is at, in a word or two, if that is worth one. */
export function StatusText({ chat }: { chat: SessionSummary }) {
  const status = chat.settledAt === null ? statusOf(chat) : ({ text: 'Settled', tone: 'quiet' } as const);

  return status && <span {...stylex.props(styles.status, styles[status.tone])}>{status.text}</span>;
}

type Props = {
  chat: SessionSummary;
  isUnder?: boolean;
  /** What the heading over the row says already. */
  isSaid?: boolean;
  actions?: readonly ReactNode[] | undefined;
};

/** One chat of the sidebar: what it is, how it stands and where it works. It leads to the chat. */
export function ChatRow({ chat, isUnder, isSaid, actions }: Props) {
  const now = useNow();
  const isCurrent = useMatch({
    from: '/_in/_shell/chats/$id',
    shouldThrow: false,
    select: ({ params }) => params.id === chat.id,
  });
  const isSettled = chat.settledAt !== null;
  const hasStatus = !isSettled && !isSaid && statusOf(chat) !== undefined;
  const fades = actions && styles.fades(maskOf(actions.length));

  return (
    <li {...stylex.props(styles.row, stylex.defaultMarker())}>
      <Link
        to="/chats/$id"
        params={{ id: chat.id }}
        {...stylex.props(styles.text, isUnder && styles.under, isCurrent && styles.current)}
      >
        <span {...stylex.props(styles.first, fades)}>
          <span {...stylex.props(styles.title, chat.openRequests > 0 && styles.strong, isSettled && styles.settled)}>
            {chat.title ?? 'New chat'}
          </span>
          <time dateTime={chat.updatedAt} {...stylex.props(styles.time, actions && styles.covered)}>
            {ago(chat.updatedAt, now)}
          </time>
        </span>
        {(hasStatus || chat.baseRepo) && (
          <span {...stylex.props(styles.second, fades)}>
            {hasStatus && <StatusText chat={chat} />}
            {chat.baseRepo && <span {...stylex.props(styles.repo)}>{repoName(chat.baseRepo.url)}</span>}
          </span>
        )}
      </Link>
      {actions && <div {...stylex.props(styles.actions)}>{actions}</div>}
    </li>
  );
}
