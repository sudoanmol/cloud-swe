import { applySessions, type HeldSessions } from '@cloud-swe/protocol/apply';
import { type QueryClient, queryOptions, skipToken } from '@tanstack/react-query';

import type { LiveSocket } from './socket.ts';

/** The main list as the server has it now. The live socket fills it, so the query itself never asks. */
export const sessionsQuery = queryOptions<HeldSessions>({
  queryKey: ['sessions'],
  queryFn: skipToken,
  staleTime: Infinity,
  gcTime: Infinity,
});

/** Keeps the main list up to date until the returned function is called. */
export const followSessions = (live: LiveSocket, client: QueryClient) =>
  live.follow(
    () => ({ kind: 'sessions' }),
    (frame) => {
      if (frame.kind !== 'sessions') return;
      client.setQueryData(sessionsQuery.queryKey, (held) => applySessions(held, frame.event));
    },
  );
