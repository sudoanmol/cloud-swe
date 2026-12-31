import { type QueryClient, queryOptions, skipToken } from '@tanstack/react-query';

import { sessionsQuery } from './sessions.ts';

const REMEMBERED = 'signed-in';

/** Whether somebody is signed in. The live socket finds out, so until it has, this is only what the last visit left. */
export const signedInQuery = queryOptions<boolean>({
  queryKey: ['signed-in'],
  queryFn: skipToken,
  staleTime: Infinity,
  gcTime: Infinity,
});

/** Starts from the last visit, so nobody who is signed in sees the login on the way in. Returns where to tell the news. */
export function keepSignedIn(client: QueryClient) {
  if (localStorage.getItem(REMEMBERED)) client.setQueryData(signedInQuery.queryKey, true);

  return (isSignedIn: boolean) => {
    client.setQueryData(signedInQuery.queryKey, isSignedIn);
    if (isSignedIn) return localStorage.setItem(REMEMBERED, 'yes');
    localStorage.removeItem(REMEMBERED);
    client.removeQueries({ queryKey: sessionsQuery.queryKey });
  };
}
