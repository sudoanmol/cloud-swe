import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { BookMarked, ChevronLeft, Ellipsis } from 'lucide-react';
import { Suspense, useState } from 'react';

import { useRemembered } from '../data/remembered.ts';
import { repoName } from '../data/repo-name.ts';
import { sidebarOpen } from '../sidebar/choices.ts';
import { color, screen } from '../tokens.stylex.ts';
import { buttonLook } from '../ui/button-look.ts';
import { Button, IconButton } from '../ui/button.tsx';
import { part } from '../ui/part.ts';
import { baseOf, changesQuery } from './changes-query.ts';
import { Lines } from './lines.tsx';

const ChatMenu = part(() => import('./chat-menu.tsx'));
const SandboxState = part(() => import('./sandbox-state.tsx'));

const styles = stylex.create({
  head: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 4,
    minHeight: { default: 52, [screen.phone]: 'calc(52px + env(safe-area-inset-top))' },
    paddingInline: { default: '20px 12px', [screen.phone]: 6 },
    paddingTop: { default: 0, [screen.phone]: 'env(safe-area-inset-top)' },
  },
  // Beside the buttons that are there while the sidebar is closed (routes/_in/_shell.tsx).
  apart: { paddingInlineStart: { default: 132, [screen.phone]: 6 } },
  back: { display: { default: 'none', [screen.phone]: 'inline-flex' } },
  // A phone has no room for both in one line.
  about: {
    display: 'flex',
    alignItems: { default: 'center', [screen.phone]: 'flex-start' },
    flexDirection: { default: 'row', [screen.phone]: 'column' },
    flexGrow: 1,
    columnGap: 12,
    minWidth: 0,
  },
  title: {
    maxWidth: '100%',
    minWidth: 0,
    overflow: 'hidden',
    fontSize: 14,
    fontWeight: 550,
    lineHeight: { default: '22px', [screen.phone]: '20px' },
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  repo: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 6,
    maxWidth: { default: '45%', [screen.phone]: '100%' },
    color: color.inkMuted,
    fontSize: { default: 13, [screen.phone]: 12 },
    lineHeight: { default: '22px', [screen.phone]: '16px' },
  },
  icon: { flexShrink: 0 },
  name: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // Room for the sandbox's state, so nothing moves when it comes.
  early: { flexShrink: 0, width: 32 },
  changes: { paddingInline: 8 },
});

type ChangesProps = { session: Session; onOpen: () => void };

/**
 * Opens the changes, and says how many there are while that is free to ask. Reading them wakes a sleeping sandbox, which
 * then stays awake for minutes that somebody pays for.
 */
function ChangesButton({ session, onOpen }: ChangesProps) {
  const isAwake = session.workspace.state === 'running';
  const { data } = useQuery({
    ...changesQuery(session, 'branch', false),
    enabled: isAwake,
  });
  if (data?.totals.files === 0) return null;

  return (
    <Button
      tone="ghost"
      aria-label={data && `Changes: ${data.totals.added} lines added, ${data.totals.removed} removed`}
      onClick={onOpen}
      style={styles.changes}
    >
      {data ? <Lines added={data.totals.added} removed={data.totals.removed} /> : 'Changes'}
    </Button>
  );
}

function More({ session }: { session: Session }) {
  const [isPressed, setPressed] = useState(false);

  const early = (
    <IconButton label="More" aria-haspopup="menu" onClick={() => setPressed(true)}>
      <Ellipsis size={17} aria-hidden />
    </IconButton>
  );

  return (
    <Suspense fallback={early}>
      <ChatMenu session={session} isOpenFirst={isPressed} />
    </Suspense>
  );
}

type Props = {
  title: string | undefined;
  session: Session | undefined;
  isChangesOpen: boolean;
  onChanges: () => void;
};

/** What the chat is about, and what can be done with all of it. */
export function Head({ title, session, isChangesOpen, onChanges }: Props) {
  const [isOpen] = useRemembered(sidebarOpen);
  const repo = session && baseOf(session);

  return (
    <header {...stylex.props(styles.head, !isOpen && styles.apart)}>
      <Link to="/" aria-label="All chats" {...stylex.props(buttonLook({ tone: 'ghost', size: 'icon' }), styles.back)}>
        <ChevronLeft size={20} aria-hidden />
      </Link>
      <div {...stylex.props(styles.about)}>
        <h1 {...stylex.props(styles.title)}>{title}</h1>
        {repo && (
          <span title="Repository" {...stylex.props(styles.repo)}>
            <BookMarked size={13} aria-hidden {...stylex.props(styles.icon)} />
            <span {...stylex.props(styles.name)}>{repoName(repo.url)}</span>
          </span>
        )}
      </div>
      {session && (
        <Suspense fallback={<span {...stylex.props(styles.early)} />}>
          <SandboxState
            state={session.workspace.state}
            wait={session.workspace.wait}
            sleepsAt={session.workspace.sleepsAt}
          />
        </Suspense>
      )}
      {repo && !isChangesOpen && <ChangesButton session={session} onOpen={onChanges} />}
      {session && <More session={session} />}
    </header>
  );
}
