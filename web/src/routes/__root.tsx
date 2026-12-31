import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, Outlet } from '@tanstack/react-router';

import type { LiveSocket } from '../live/socket.ts';

export const Route = createRootRouteWithContext<{ queryClient: QueryClient; live: LiveSocket }>()({
  component: Outlet,
});
