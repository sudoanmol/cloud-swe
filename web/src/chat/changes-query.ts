import type { Session } from '@cloud-swe/protocol';
import type { Changes, GitRefs } from '@cloud-swe/protocol/changes';
import { keepPreviousData, queryOptions } from '@tanstack/react-query';

import { api } from '../data/api.ts';

/** `branch` for all since the main branch, `uncommitted`, or a commit's ID. */
export type Scope = 'branch' | 'uncommitted' | (string & {});

/** Changes as an agent's work does: with each run, and when it ends. */
const momentOf = ({ run }: Session) => (run.kind === 'idle' ? 'idle' : `${run.runId} ${run.kind}`);

const HALF_MINUTE = 30_000;

export const changesQuery = (session: Session, scope: Scope, hasPatches: boolean) =>
  queryOptions({
    queryKey: ['changes', session.id, scope, hasPatches, momentOf(session)],
    queryFn: () => {
      const query = new URLSearchParams(
        scope === 'branch' || scope === 'uncommitted' ? { scope } : { scope: 'commit', commit: scope },
      );
      if (!hasPatches) query.set('patches', 'false');

      return api<Changes>('GET', `/sessions/${session.id}/changes?${query.toString()}`);
    },
    staleTime: HALF_MINUTE,
    placeholderData: keepPreviousData,
    retry: false,
    // The panel says it where the changes would be.
    meta: { isShown: true },
  });

export const refsQuery = (session: Session) =>
  queryOptions({
    queryKey: ['refs', session.id, momentOf(session)],
    queryFn: () => api<GitRefs>('GET', `/sessions/${session.id}/changes/refs`),
    staleTime: HALF_MINUTE,
    placeholderData: keepPreviousData,
    retry: false,
    // The panel says it where the changes would be.
    meta: { isShown: true },
  });

export const baseOf = ({ repos }: Session) => repos.find(({ base }) => base);
