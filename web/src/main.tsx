// In parts by script: a browser gets only those that the text on the page needs.
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './base.css';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { type ReactNode, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';

import { ApiError } from './data/api.ts';
import { askAgain } from './data/until-answered.ts';
import { followSessions } from './live/sessions.ts';
import { keepSignedIn } from './live/signed-in.ts';
import { LiveSocket } from './live/socket.ts';
import { NotFound } from './not-found.tsx';
import { routeTree } from './routeTree.gen.ts';
import { stayAboveKeyboard } from './ui/keyboard.ts';
import { loadAhead, part } from './ui/part.ts';
import { showError, showReachable } from './ui/toast.ts';
import { keepUpdated, stayWhile } from './updates.ts';

// Safari on iOS zooms the page into a field whose text is smaller than 16 pixels, unless the page has a largest scale.
// Two fingers still zoom there. Elsewhere they wouldn't, so only iOS gets one.
if (CSS.supports('-webkit-touch-callout', 'none'))
  document
    .querySelector('meta[name=viewport]')
    ?.setAttribute('content', 'width=device-width, viewport-fit=cover, maximum-scale=1');

/** One that is shown where it happened says so, and the live socket finds out by itself that nobody is signed in. */
const showOther = (error: Error, { meta }: { meta: Meta | undefined }) => {
  if (!meta?.isShown && !(error instanceof ApiError && error.status === 401)) showError(error);
};

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: showOther }),
  mutationCache: new MutationCache({ onError: (error, _sent, _context, mutation) => showOther(error, mutation) }),
  // The server's no is final. Only what may be over in a moment is asked again.
  defaultOptions: {
    queries: { retry: (count, error) => count < 2 && !(error instanceof ApiError && error.status < 500) },
    // Without a network too: what a person does is noted down at once, or fails where they see it.
    mutations: { networkMode: 'always' },
  },
});

stayWhile(() => queryClient.isMutating() > 0);
const checkForBuild = keepUpdated();

const live = new LiveSocket(new URL('/v1/live', location.href).href.replace(/^http/, 'ws'), {
  opened() {
    // A deploy ends every connection, so a new one is when there may be a new build.
    checkForBuild();
    askAgain();
  },
  signedIn: keepSignedIn(queryClient),
  reachable: showReachable,
});

stayAboveKeyboard();

// Before anything renders: every page shows it.
followSessions(live, queryClient);

const wake = () => {
  if (document.visibilityState === 'visible') live.wake();
};

document.addEventListener('visibilitychange', wake);
window.addEventListener('online', wake);
window.addEventListener('error', ({ error }) => {
  // Without one it is only the browser's note that a layout took a second pass, which a toast can cause itself.
  if (error) showError(error);
});
window.addEventListener('unhandledrejection', ({ reason }) => showError(reason));

const router = createRouter({
  routeTree,
  context: { queryClient, live },
  // Loads a page once the pointer has rested on its link for 50 ms, or on focus or touch.
  defaultPreload: 'intent',
  defaultPreloadDelay: 50,
  // Data lives in TanStack Query, so the router never keeps any of its own.
  defaultPreloadStaleTime: 0,
  // The page before never stays under the address of the next one: if its code isn't there by then, its place is empty.
  defaultPendingComponent: () => null,
  defaultPendingMs: 50,
  defaultPendingMinMs: 0,
  defaultNotFoundComponent: NotFound,
});

type Meta = { isShown?: boolean };

declare module '@tanstack/react-query' {
  interface Register {
    queryMeta: Meta;
    mutationMeta: Meta;
  }
}

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

// Without them the app still works.
const noToasts = { default: (): ReactNode => null };
const Toasts = part<() => ReactNode>(() => import('./ui/toasts.tsx').catch(() => noToasts));

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');

// After the page's own files, which matter more.
window.addEventListener('load', () => {
  const pages = Object.values({ ...router.routesById });
  void loadAhead(pages.map((page) => async () => router.loadRouteChunk(page)));
});

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
    <Suspense>
      <Toasts />
    </Suspense>
  </StrictMode>,
);
