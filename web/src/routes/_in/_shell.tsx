import * as stylex from '@stylexjs/stylex';
import { createFileRoute, Link, Outlet, useLocation, useRouter } from '@tanstack/react-router';
import { PanelLeft, SquarePen } from 'lucide-react';
import { Suspense, useEffect, useState } from 'react';

import { useRemembered } from '../../data/remembered.ts';
import { askForAccount } from '../../data/start.ts';
import { isSection, type Section } from '../../settings/sections.ts';
import { sidebarOpen } from '../../sidebar/choices.ts';
import { SearchButton, Sidebar } from '../../sidebar/sidebar.tsx';
import { color, font, screen } from '../../tokens.stylex.ts';
import { buttonLook } from '../../ui/button-look.ts';
import { IconButton } from '../../ui/button.tsx';
import { part } from '../../ui/part.ts';

export const Route = createFileRoute('/_in/_shell')({
  // Over whichever page is open. In the address, so that going back closes them.
  validateSearch: ({ settings }: { settings?: unknown }): { settings?: Section } =>
    isSection(settings) ? { settings } : {},
  loader: ({ context }) => askForAccount(context.queryClient),
  component: Shell,
});

const SearchDialog = part(() => import('../../sidebar/search.tsx'));
const Settings = part(() => import('../../settings/settings.tsx'));

const styles = stylex.create({
  // The parts scroll, never the page. Something fixed along the top also keeps iOS from blurring it under the status bar.
  page: {
    position: 'fixed',
    top: 0,
    left: 0,
    display: 'flex',
    width: '100%',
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

/** The settings, over the page. They stay as they were while they close. */
function SettingsSlot() {
  const { settings } = Route.useSearch();
  const [section, setSection] = useState(settings);
  if (settings && settings !== section) setSection(settings);
  const { history } = useRouter();
  const navigate = Route.useNavigate();
  const go = (next?: Section) =>
    void navigate({ to: '.', search: (held) => ({ ...held, settings: next }), replace: true });

  return (
    section && (
      <Suspense>
        <Settings
          section={section}
          isOpen={settings !== undefined}
          onSection={go}
          // Who came by their address has nothing to go back to.
          onClose={() => (history.canGoBack() ? history.back() : go())}
        />
      </Suspense>
    )
  );
}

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
          <Sidebar onSearch={find} />
        </aside>
      )}
      <main {...stylex.props(styles.main, isList && styles.notOnPhone)}>
        {!isOpen && (
          <div {...stylex.props(styles.corner)}>
            <SearchButton onSearch={find} />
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
      <SettingsSlot />
      {search !== 'never' && (
        <Suspense>
          <SearchDialog isOpen={search === 'open'} onClose={() => setSearch('closed')} />
        </Suspense>
      )}
    </div>
  );
}
