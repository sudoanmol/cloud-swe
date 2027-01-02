import { useQuery } from '@tanstack/react-query';

import { environmentsQuery, repositoriesQuery } from '../data/queries.ts';
import { useRemembered } from '../data/remembered.ts';
import { environmentChoice, repoChoice } from './choices.ts';

/** The repository that the next chat works in, and the branch it starts from once that is known. */
export function useChosenRepo() {
  const [chosen] = useRemembered(repoChoice);
  const { data: repositories } = useQuery(repositoriesQuery);
  if (!chosen) return null;

  const known = repositories?.find(({ url }) => url === chosen.url);
  const usual = known?.defaultBranch;

  return {
    url: chosen.url,
    name: known?.name ?? chosen.url.replace(/^https:\/\/[^/]+\//, ''),
    usual,
    branch: chosen.branch ?? usual,
  };
}

/**
 * The name of the environment that the next chat works with. One that was deleted is none, but that takes the list to say:
 * until it is there the choice stands, and the server refuses a chat with one that is gone.
 */
export function useChosenEnvironment() {
  const [chosen] = useRemembered(environmentChoice);
  const { data: environments } = useQuery(environmentsQuery);
  const isGone = environments?.every(({ name }) => name !== chosen);

  return isGone ? undefined : (chosen ?? undefined);
}
