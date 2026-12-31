import { z } from 'zod';

import { BranchName, RepoUrl } from './git.ts';
import { Timestamp } from './primitives.ts';

// GET /v1/account: the signed-in GitHub account, from what sign-in stored. No GitHub call. Its picture is at
// GET /v1/account/avatar, by way of the server: a page of the app loads nothing from another host.
export const Account = z.strictObject({
  github: z.strictObject({
    // GitHub's numeric user ID, as decimal digits.
    id: z.string().regex(/^\d+$/),
    login: z.string().min(1),
    // The profile's display name, or the login when it has none.
    name: z.string().min(1),
  }),
});

// One repository an installation of the GitHub App can reach.
export const Repository = z.strictObject({
  // Canonical, so it can go straight into CreateSessionRequest.repo.url.
  url: RepoUrl,
  // `owner/repo`, as SessionSummary.baseRepo.name shows it.
  name: z.string().min(1),
  private: z.boolean(),
  defaultBranch: z.string().min(1),
  // The newest push GitHub knows of; null when it has none.
  pushedAt: Timestamp.nullable(),
});

export type Repository = z.infer<typeof Repository>;

// GET /v1/repositories: every installation's repositories, newest push first (no push last, then by name), each once.
export const ListRepositoriesResponse = z.strictObject({ repositories: z.array(Repository) });

export type ListRepositoriesResponse = z.infer<typeof ListRepositoriesResponse>;

// GET /v1/repositories/branches: the names of a GitHub repository's branches, in GitHub's order, the first BRANCH_LIMIT.
export const BRANCH_LIMIT = 500;

export const ListBranchesQuery = z.strictObject({
  repo: RepoUrl.refine((url) => url.startsWith('https://github.com/'), 'Only GitHub lists branches'),
});

export const ListBranchesResponse = z.strictObject({ branches: z.array(BranchName).max(BRANCH_LIMIT) });

export type ListBranchesResponse = z.infer<typeof ListBranchesResponse>;

// GET /v1/github-app: where to install the server's GitHub App, and the logins of the accounts it is installed on. Asks
// GitHub each time, so a client that comes back from installing it sees it at once.
export const GitHubApp = z.strictObject({ installUrl: z.url(), accounts: z.array(z.string().min(1)) });

export type GitHubApp = z.infer<typeof GitHubApp>;
