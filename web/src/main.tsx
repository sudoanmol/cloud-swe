// In parts by script: a browser gets only those that the text on the page needs.
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './base.css';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { followSessions } from './live/sessions.ts';
import { keepSignedIn } from './live/signed-in.ts';
import { LiveSocket } from './live/socket.ts';
import { NotFound } from './not-found.tsx';
import { routeTree } from './routeTree.gen.ts';
import { showError, showReachable } from './ui/toast.ts';
import { Toasts } from './ui/toasts.tsx';
import { keepUpdated } from './updates.ts';

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: showError }),
  mutationCache: new MutationCache({ onError: showError }),
});

// A deploy ends every connection, so a new one is when there may be a new build.
const live = new LiveSocket(new URL('/v1/live', location.href).href.replace(/^http/, 'ws'), {
  opened: keepUpdated(),
  signedIn: keepSignedIn(queryClient),
  reachable: showReachable,
});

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
  // Loads a page once the pointer has rested on its link for 50 ms, or on focus or touch.
  defaultPreload: 'intent',
  defaultPreloadDelay: 50,
  // Data lives in TanStack Query, so the router never keeps any of its own, and never holds a page back to show that it
  // is loading (its default keeps that up for half a second).
  defaultPreloadStaleTime: 0,
  defaultPendingMs: 0,
  defaultPendingMinMs: 0,
  defaultNotFoundComponent: NotFound,
  scrollRestoration: true,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
    <Toasts />
  </StrictMode>,
);
