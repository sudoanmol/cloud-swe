import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronLeft, Ellipsis } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';

import { useRemembered } from '../data/remembered.ts';
import { DeleteDialog } from '../sidebar/acts.ts';
import { sidebarOpen } from '../sidebar/choices.ts';
import { screen } from '../tokens.stylex.ts';
import { buttonLook } from '../ui/button-look.ts';
import { Button, IconButton } from '../ui/button.tsx';
import { baseOf, changesQuery } from './changes-query.ts';
import { Lines } from './lines.tsx';

const ChatMenu = lazy(() => import('./chat-menu.tsx'));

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
  title: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    fontSize: { default: 14, [screen.phone]: 15 },
    fontWeight: 550,
    lineHeight: '22px',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  changes: { paddingInline: 8 },
});

type ChangesProps = { session: Session; onOpen: () => void; onIntent: () => void };

/**
 * Opens the changes, and says how many there are while that is free to ask. Reading them wakes a sleeping sandbox, which
 * then stays awake for minutes that somebody pays for.
 */
function ChangesButton({ session, onOpen, onIntent }: ChangesProps) {
  const isAwake = session.workspace.state === 'running';
  const { data } = useQuery({
    ...changesQuery(session, 'branch', false),
    enabled: isAwake,
    // What it can't say, the panel does.
    meta: { isShown: true },
  });
  if (data?.totals.files === 0) return null;

  return (
    <Button
      tone="ghost"
      aria-label={data && `Changes: ${data.totals.added} lines added, ${data.totals.removed} removed`}
      onClick={onOpen}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      style={styles.changes}
    >
      {data ? <Lines added={data.totals.added} removed={data.totals.removed} /> : 'Changes'}
    </Button>
  );
}

function More({ session }: { session: Session }) {
  const [isPressed, setPressed] = useState(false);
  const [dialog, setDialog] = useState<'never' | 'open' | 'closed'>('never');

  const early = (
    <IconButton label="More" aria-haspopup="menu" onClick={() => setPressed(true)}>
      <Ellipsis size={17} aria-hidden />
    </IconButton>
  );

  return (
    <>
      <Suspense fallback={early}>
        <ChatMenu session={session} isOpenFirst={isPressed} onDelete={() => setDialog('open')} />
      </Suspense>
      {dialog !== 'never' && (
        <Suspense>
          <DeleteDialog
            id={session.id}
            title={session.title}
            isOpen={dialog === 'open'}
            onClose={() => setDialog('closed')}
          />
        </Suspense>
      )}
    </>
  );
}

type Props = {
  title: string | undefined;
  session: Session | undefined;
  isChangesOpen: boolean;
  onChanges: () => void;
  onChangesIntent: () => void;
};

/** What the chat is about, and what can be done with all of it. */
export function Head({ title, session, isChangesOpen, onChanges, onChangesIntent }: Props) {
  const [isOpen] = useRemembered(sidebarOpen);

  return (
    <header {...stylex.props(styles.head, !isOpen && styles.apart)}>
      <Link to="/" aria-label="All chats" {...stylex.props(buttonLook({ tone: 'ghost', size: 'icon' }), styles.back)}>
        <ChevronLeft size={22} aria-hidden />
      </Link>
      <h1 {...stylex.props(styles.title)}>{title}</h1>
      {session && baseOf(session) && !isChangesOpen && (
        <ChangesButton session={session} onOpen={onChanges} onIntent={onChangesIntent} />
      )}
      {session && <More session={session} />}
    </header>
  );
}
