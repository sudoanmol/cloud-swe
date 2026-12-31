import * as stylex from '@stylexjs/stylex';
import { createFileRoute, Link, Outlet, useLocation } from '@tanstack/react-router';
import { PanelLeft, SquarePen } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';

import { useRemembered } from '../../data/remembered.ts';
import { askForAccount } from '../../data/start.ts';
import { sidebarOpen } from '../../sidebar/choices.ts';
import { SearchButton, Sidebar } from '../../sidebar/sidebar.tsx';
import { color, font, screen } from '../../tokens.stylex.ts';
import { buttonLook } from '../../ui/button-look.ts';
import { IconButton } from '../../ui/button.tsx';

export const Route = createFileRoute('/_in/_shell')({
  loader: ({ context }) => askForAccount(context.queryClient),
  component: Shell,
});

const loadSearch = () => import('../../sidebar/search.tsx');
const preloadSearch = () => void loadSearch();
const SearchDialog = lazy(loadSearch);

const styles = stylex.create({
  // The parts scroll, never the page.
  page: {
    display: 'flex',
    height: 'var(--screen)',
    overflow: 'hidden',
    backgroundColor: color.ground,
    color: color.ink,
    fontFamily: font.sans,
  },
  side: { flexShrink: 0, width: { default: 272, [screen.phone]: '100%' } },
  main: { position: 'relative', flexGrow: 1, minWidth: 0 },
  // A phone has room for one of them.
  notOnDesk: { display: { default: 'none', [screen.phone]: 'block' } },
  notOnPhone: { display: { default: 'block', [screen.phone]: 'none' } },
  corner: {
    position: 'absolute',
    zIndex: 1,
    top: 12,
    left: 14,
    display: { default: 'flex', [screen.phone]: 'none' },
  },
});

/** The sidebar and a page beside it. On a phone the start is the sidebar, and every other page has the screen to itself. */
function Shell() {
  const [isOpen, setOpen] = useRemembered(sidebarOpen);
  const isList = useLocation({ select: ({ pathname }) => pathname === '/' });
  const [search, setSearch] = useState<'never' | 'open' | 'closed'>('never');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'k' && key !== 'b') return;
      event.preventDefault();
      if (key === 'b') sidebarOpen.write(!sidebarOpen.read());
      else setSearch((held) => (held === 'open' ? 'closed' : 'open'));
    };

    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const find = () => setSearch('open');

  // Shown by neither or one of the two styles, each of which hides it on one kind of screen.
  const sideStyles = [!isOpen && styles.notOnDesk, !isList && styles.notOnPhone];

  return (
    <div {...stylex.props(styles.page)}>
      {(isOpen || isList) && (
        <aside {...stylex.props(styles.side, sideStyles)}>
          <Sidebar onSearch={find} onSearchIntent={preloadSearch} />
        </aside>
      )}
      <main {...stylex.props(styles.main, isList && styles.notOnPhone)}>
        {!isOpen && (
          <div {...stylex.props(styles.corner)}>
            <SearchButton onSearch={find} onIntent={preloadSearch} />
            <IconButton label="Open the sidebar (⌘B)" onClick={() => setOpen(true)}>
              <PanelLeft size={17} aria-hidden />
            </IconButton>
            <Link
              to="/new"
              aria-label="New chat"
              title="New chat"
              {...stylex.props(buttonLook({ tone: 'ghost', size: 'icon' }))}
            >
              <SquarePen size={16} aria-hidden />
            </Link>
          </div>
        )}
        <Outlet />
      </main>
      {search !== 'never' && (
        <Suspense>
          <SearchDialog isOpen={search === 'open'} onClose={() => setSearch('closed')} />
        </Suspense>
      )}
    </div>
  );
}
