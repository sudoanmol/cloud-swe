import type { SessionSummary } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRight, ListFilter, LogOut, PanelLeft, Search, SquarePen } from 'lucide-react';
import type { ReactNode } from 'react';

import { api } from '../data/api.ts';
import { accountQuery } from '../data/queries.ts';
import { type Remembered, useRemembered } from '../data/remembered.ts';
import { sessionsQuery, settledQuery } from '../live/sessions.ts';
import { color, ease, radius, screen } from '../tokens.stylex.ts';
import { AppName } from '../ui/app-name.tsx';
import { IconButton } from '../ui/button.tsx';
import { ChoiceMenu } from '../ui/picker.tsx';
import { DeleteButton, SettleButton } from './chat-actions.tsx';
import { ChatRow } from './chat-row.tsx';
import { repoFilter, settledOpen, sidebarOpen, workingOpen } from './choices.ts';
import { type Family, groupsOf, isWorking, reposOf } from './groups.ts';

const styles = stylex.create({
  column: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    backgroundColor: { default: color.side, [screen.phone]: color.ground },
    borderRightColor: color.line,
    borderRightStyle: 'solid',
    borderRightWidth: { default: 1, [screen.phone]: 0 },
  },
  head: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    paddingBlock: { default: '14px 10px', [screen.phone]: 'calc(10px + env(safe-area-inset-top)) 10px' },
    paddingInline: { default: '16px 10px', [screen.phone]: '18px 10px' },
  },
  home: {
    marginRight: 'auto',
    borderRadius: radius.small,
    outlineColor: color.sky,
    outlineOffset: 3,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
  },
  // A phone shows either the list or a page, so there is nothing to close.
  desk: { display: { default: 'inline-flex', [screen.phone]: 'none' } },
  top: { display: 'flex', flexDirection: 'column', flexShrink: 0, gap: 4, paddingBlock: '4px 0', paddingInline: 8 },
  newChat: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    height: { default: 34, [screen.phone]: 44 },
    paddingInline: 10,
    backgroundColor: color.active,
    borderRadius: radius.medium,
    fontSize: { default: 13, [screen.phone]: 15 },
    fontWeight: 500,
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    transform: { default: 'none', ':active': 'scale(0.98)' },
    transitionDuration: '120ms',
    transitionProperty: 'transform',
    transitionTimingFunction: ease.out,
    userSelect: 'none',
  },
  filter: { width: '100%', paddingInline: '10px 8px', gap: 10 },
  filtered: { color: color.ink },
  lists: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    paddingBottom: 12,
    paddingInline: 8,
  },
  // The shelves lie at the bottom, and are pushed on from there once the lists are longer than the screen.
  lowest: { marginTop: 'auto' },
  label: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    width: '100%',
    paddingBlock: '18px 6px',
    paddingInline: 10,
    color: color.inkFaint,
    fontSize: 12,
    fontWeight: 500,
    outlineColor: color.sky,
    outlineOffset: -4,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    userSelect: 'none',
  },
  count: { fontVariantNumeric: 'tabular-nums', fontWeight: 400 },
  chevron: { marginLeft: 'auto', transitionDuration: '140ms', transitionProperty: 'transform' },
  turned: { transform: 'rotate(90deg)' },
  list: { display: 'flex', flexDirection: 'column', gap: 1 },
  more: {
    paddingBlock: 8,
    paddingInline: 10,
    color: { default: color.inkMuted, ':hover': color.ink },
    fontSize: 13,
    fontWeight: 500,
  },
  foot: {
    flexShrink: 0,
    paddingBlock: { default: 8, [screen.phone]: '8px calc(8px + env(safe-area-inset-bottom))' },
    paddingInline: 8,
    borderTopColor: color.line,
    borderTopStyle: 'solid',
    borderTopWidth: 1,
  },
  person: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    width: '100%',
    height: { default: 40, [screen.phone]: 46 },
    paddingInline: 8,
    backgroundColor: { default: 'transparent', [screen.pointer]: { default: 'transparent', ':hover': color.hover } },
    borderRadius: radius.medium,
    color: { default: color.inkFaint, [screen.pointer]: { default: color.inkFaint, ':hover': color.ink } },
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    userSelect: 'none',
  },
  face: { flexShrink: 0, width: 24, height: 24, backgroundColor: color.active, borderRadius: '50%' },
  login: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    color: color.ink,
    fontSize: { default: 13, [screen.phone]: 15 },
    fontWeight: 500,
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

/** A heading that folds its list away, and remembers it. */
function Shelf({
  name,
  count,
  open,
  isFirst,
  children,
}: {
  name: string;
  count?: number;
  open: Remembered<boolean>;
  isFirst: boolean;
  children: ReactNode;
}) {
  const [isOpen, setOpen] = useRemembered(open);

  return (
    <section aria-label={name} {...stylex.props(isFirst && styles.lowest)}>
      <h2>
        <button type="button" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)} {...stylex.props(styles.label)}>
          {name}
          {!isOpen && count !== undefined && <span {...stylex.props(styles.count)}>{count}</span>}
          <ChevronRight size={13} aria-hidden {...stylex.props(styles.chevron, isOpen && styles.turned)} />
        </button>
      </h2>
      {isOpen && children}
    </section>
  );
}

function Families({ families, isBusy }: { families: readonly Family[]; isBusy?: boolean }) {
  return (
    <ul {...stylex.props(styles.list)}>
      {families.flatMap(({ chat, subagents }) =>
        [chat, ...subagents].map((one) => (
          <ChatRow
            key={one.id}
            chat={one}
            isUnder={one !== chat}
            // Done is what a chat under "Needs you" is, and working one under "Working", unless it says more.
            isSaid={one.openRequests === 0 && (one.run.kind === 'completed' || (isBusy && one.run.kind === 'running'))}
            actions={isWorking(one) ? undefined : <SettleButton id={one.id} isSettled={false} />}
          />
        )),
      )}
    </ul>
  );
}

type SettledProps = { chats: readonly SessionSummary[]; hasMore: boolean; isLoading: boolean; onMore: () => void };

/** The chats that are done, as far back as anyone scrolls. */
function Settled({ chats, hasMore, isLoading, onMore }: SettledProps) {
  return (
    <>
      <ul {...stylex.props(styles.list)}>
        {chats.map((chat) => (
          <ChatRow
            key={chat.id}
            chat={chat}
            actions={
              <>
                <SettleButton id={chat.id} isSettled />
                <DeleteButton id={chat.id} title={chat.title} />
              </>
            }
          />
        ))}
      </ul>
      {hasMore && (
        <button type="button" disabled={isLoading} onClick={onMore} {...stylex.props(styles.more)}>
          Show more
        </button>
      )}
    </>
  );
}

function Filter({ repos }: { repos: readonly { url: string; name: string }[] }) {
  const [repo, setRepo] = useRemembered(repoFilter);

  const options = [
    { value: '', label: 'All repositories' },
    ...repos.map(({ url, name }) => ({ value: url, label: name })),
    { value: 'none', label: 'No repository' },
  ];

  return (
    <ChoiceMenu
      label="Filter by repository"
      options={options}
      value={repo ?? ''}
      onPick={(value) => setRepo(value || null)}
      icon={<ListFilter size={15} aria-hidden />}
      shown={options.find(({ value }) => value === (repo ?? ''))?.label ?? 'All repositories'}
      style={[styles.filter, repo !== null && styles.filtered]}
    />
  );
}

const signOut = async () => {
  await api('POST', '/auth/sign-out');
  // Opens the app anew, with nothing of the account left in memory.
  location.assign('/');
};

function Person() {
  const { data: account } = useQuery(accountQuery);
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the page opens anew.
  const { mutate, isPending } = useMutation({ mutationFn: signOut });
  const login = account?.login ?? '';

  return (
    <button
      type="button"
      title="Sign out"
      aria-label={`Sign out ${login}`}
      disabled={isPending}
      onClick={() => mutate()}
      {...stylex.props(styles.person)}
    >
      <img src="/v1/account/avatar" alt="" width={24} height={24} {...stylex.props(styles.face)} />
      <span {...stylex.props(styles.login)}>{login}</span>
      <LogOut size={15} aria-hidden />
    </button>
  );
}

/** Finds a chat, and is loaded once somebody may press it. */
export function SearchButton({ onSearch, onIntent }: { onSearch: () => void; onIntent: () => void }) {
  return (
    <IconButton label="Search (⌘K)" onClick={onSearch} onPointerEnter={onIntent} onFocus={onIntent}>
      <Search size={17} aria-hidden />
    </IconButton>
  );
}

/** Every chat, by what it needs. A group with nothing in it isn't there. */
export function Sidebar({ onSearch, onSearchIntent }: { onSearch: () => void; onSearchIntent: () => void }) {
  const { data } = useQuery(sessionsQuery);
  const [repo] = useRemembered(repoFilter);
  const [, setOpen] = useRemembered(sidebarOpen);
  const sessions = data?.sessions ?? [];
  const { needsYou, working } = groupsOf(sessions, repo);
  // Asked for even while it is folded, to know whether there is anything to unfold. Another filter's stay until its own come.
  const settled = useInfiniteQuery({ ...settledQuery(repo), placeholderData: keepPreviousData });
  // One that was moved back is in the live list before this one has loaded again.
  const unsettled = new Set(sessions.map(({ id }) => id));
  const done = settled.data?.pages.flatMap((page) => page.sessions).filter(({ id }) => !unsettled.has(id)) ?? [];
  const hasChats = sessions.length > 0 || done.length > 0;

  return (
    <div {...stylex.props(styles.column)}>
      <header {...stylex.props(styles.head)}>
        <Link to="/" {...stylex.props(styles.home)}>
          <AppName />
        </Link>
        <SearchButton onSearch={onSearch} onIntent={onSearchIntent} />
        <IconButton label="Close the sidebar (⌘B)" onClick={() => setOpen(false)} style={styles.desk}>
          <PanelLeft size={17} aria-hidden />
        </IconButton>
      </header>
      <div {...stylex.props(styles.top)}>
        <Link to="/new" {...stylex.props(styles.newChat)}>
          <SquarePen size={16} aria-hidden />
          New chat
        </Link>
        {(hasChats || repo !== null) && <Filter repos={reposOf(sessions, repo)} />}
      </div>
      <nav aria-label="Chats" {...stylex.props(styles.lists)}>
        {needsYou.length > 0 && (
          <section aria-label="Needs you">
            <h2 {...stylex.props(styles.label)}>Needs you</h2>
            <Families families={needsYou} />
          </section>
        )}
        {working.length > 0 && (
          <Shelf name="Working" count={working.length} open={workingOpen} isFirst>
            <Families families={working} isBusy />
          </Shelf>
        )}
        {done.length > 0 && (
          <Shelf name="Settled" open={settledOpen} isFirst={working.length === 0}>
            <Settled
              chats={done}
              hasMore={settled.hasNextPage}
              isLoading={settled.isFetchingNextPage}
              onMore={() => void settled.fetchNextPage()}
            />
          </Shelf>
        )}
      </nav>
      <footer {...stylex.props(styles.foot)}>
        <Person />
      </footer>
    </div>
  );
}
