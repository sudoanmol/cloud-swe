import type { SessionSummary } from '@cloud-swe/protocol';
import { applySessions, type HeldSessions } from '@cloud-swe/protocol/apply';
import type { SessionsEvent } from '@cloud-swe/protocol/live';
import {
  type InfiniteData,
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  skipToken,
} from '@tanstack/react-query';

import { api } from '../data/api.ts';
import type { LiveSocket } from './socket.ts';

/** The main list as the server has it now. The live socket fills it, so the query itself never asks. */
export const sessionsQuery = queryOptions<HeldSessions>({
  queryKey: ['sessions'],
  queryFn: skipToken,
  staleTime: Infinity,
  gcTime: Infinity,
});

type Page = { sessions: SessionSummary[]; nextCursor: string | null };

const SETTLED = 'settled';

/** The settled chats of a repository, `none` or, with null, all. The socket sends no list of them, only what changes. */
export const settledQuery = (repo: string | null) =>
  infiniteQueryOptions({
    queryKey: [SETTLED, repo],
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams({ settled: 'true', limit: '30' });
      if (repo) query.set('repo', repo);
      if (pageParam) query.set('cursor', pageParam);

      return api<Page>('GET', `/sessions?${query.toString()}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: ({ nextCursor }) => nextCursor,
    staleTime: Infinity,
  });

/** Whether a change to the main list also changes what is held of the settled chats. */
function touchesSettled(client: QueryClient, event: SessionsEvent) {
  if (event.kind === 'snapshot' || event.changed.some(({ settledAt }) => settledAt !== null)) return true;

  const held = client.getQueriesData<InfiniteData<Page>>({ queryKey: [SETTLED] });
  const ids = new Set(
    held.flatMap(([, data]) => data?.pages.flatMap(({ sessions }) => sessions.map(({ id }) => id)) ?? []),
  );

  return [...event.changed.map(({ id }) => id), ...event.removed].some((id) => ids.has(id));
}

/** Keeps the main list up to date, and whole, until the returned function is called. */
export function followSessions(live: LiveSocket, client: QueryClient) {
  const { queryKey } = sessionsQuery;
  // Counts what arrived, to tell whether a page is older than what is held.
  let news = 0;
  let isLoading = false;

  /** The socket brings the newest page. The older ones come after it, as the sidebar leaves out no chat that isn't settled. */
  const loadRest = async () => {
    if (isLoading) return;
    isLoading = true;

    try {
      for (;;) {
        const cursor = client.getQueryData(queryKey)?.nextCursor;
        if (!cursor) return;
        const before = news;
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each page says where the next one starts.
        const page = await api<Page>('GET', `/sessions?${new URLSearchParams({ cursor, limit: '100' }).toString()}`);
        const held = client.getQueryData(queryKey);
        if (!held) return;
        // A row may have changed since the page was read, so it is read again.
        if (before !== news) continue;
        const known = new Set(held.sessions.map(({ id }) => id));

        client.setQueryData(queryKey, {
          sessions: [...held.sessions, ...page.sessions.filter(({ id }) => !known.has(id))],
          nextCursor: page.nextCursor,
          end: (page.nextCursor !== null && page.sessions.at(-1)) || null,
        });
      }
    } catch {
      // The connection is gone, and the next one starts with a snapshot.
    } finally {
      isLoading = false;
    }
  };

  return live.follow(
    () => ({ kind: 'sessions' }),
    (frame) => {
      if (frame.kind !== 'sessions') return;
      news++;
      client.setQueryData(queryKey, (held) => applySessions(held, frame.event));
      if (touchesSettled(client, frame.event)) void client.invalidateQueries({ queryKey: [SETTLED] });
      void loadRest();
    },
  );
}
