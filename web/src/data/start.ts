// What the pages ask for before they show, in their loaders.

import type { QueryClient } from '@tanstack/react-query';

import { signedInQuery } from '../live/signed-in.ts';
import { accountQuery, environmentsQuery, modelsQuery, repositoriesQuery } from './queries.ts';

/** Nothing is asked for nobody: the login would only get refusals. */
const isIn = (client: QueryClient) => client.getQueryData(signedInQuery.queryKey) === true;

export function askForAccount(client: QueryClient) {
  if (isIn(client)) void client.prefetchQuery(accountQuery);
}

/** For the pickers of a new chat. */
export function askForChoices(client: QueryClient) {
  if (!isIn(client)) return;
  void client.prefetchQuery(modelsQuery);
  void client.prefetchQuery(repositoriesQuery);
  void client.prefetchQuery(environmentsQuery);
}

/** For the list of providers. */
export function askForModels(client: QueryClient) {
  if (isIn(client)) void client.prefetchQuery(modelsQuery);
}
