// What is asked for rather than sent over the live socket. An answer that is held shows at once, and a stale one is asked
// for again behind it.

import type { ModelProvider, ThinkingEffort } from '@cloud-swe/protocol';
import type {
  GitHubApp,
  ListBranchesResponse,
  ListRepositoriesResponse,
  Repository,
} from '@cloud-swe/protocol/account';
import type { EnvironmentView } from '@cloud-swe/protocol/environments';
import { queryOptions } from '@tanstack/react-query';

import { api } from './api.ts';

const MINUTE = 60_000;

export const accountQuery = queryOptions({
  queryKey: ['account'],
  queryFn: async () => (await api<{ github: { login: string; name: string } }>('GET', '/account')).github,
  staleTime: Infinity,
});

type Model = { id: string; name: string; efforts: ThinkingEffort[] };
export type Provider = { provider: ModelProvider; configured: boolean; models: Model[] };

export const modelsQuery = queryOptions({
  queryKey: ['models'],
  queryFn: async () => (await api<{ providers: Provider[] }>('GET', '/models')).providers,
  staleTime: 5 * MINUTE,
});

export type KeySource = 'client' | 'server' | 'disabled' | 'none';

/** Where a provider's key is from, if it has one. */
export const keyQuery = (provider: ModelProvider) =>
  queryOptions({
    queryKey: ['key', provider],
    queryFn: async () => (await api<{ source: KeySource }>('GET', `/credentials/models/${provider}`)).source,
    staleTime: MINUTE,
  });

export const githubAppQuery = queryOptions({
  queryKey: ['github-app'],
  queryFn: () => api<GitHubApp>('GET', '/github-app'),
  staleTime: MINUTE,
});

export const repositoriesQuery = queryOptions({
  queryKey: ['repositories'],
  queryFn: async (): Promise<Repository[]> =>
    (await api<ListRepositoriesResponse>('GET', '/repositories')).repositories,
  staleTime: 5 * MINUTE,
});

export const branchesQuery = (repo: string) =>
  queryOptions({
    queryKey: ['branches', repo],
    queryFn: async (): Promise<string[]> =>
      (await api<ListBranchesResponse>('GET', `/repositories/branches?repo=${encodeURIComponent(repo)}`)).branches,
    staleTime: MINUTE,
  });

export const environmentsQuery = queryOptions({
  queryKey: ['environments'],
  queryFn: async () => (await api<{ environments: EnvironmentView[] }>('GET', '/environments')).environments,
  // An agent can change one too.
  staleTime: MINUTE / 2,
});
