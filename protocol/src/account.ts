/**
 * Path: protocol/src/account.ts
 * Used by: the @cloud-swe/protocol/account package export.
 * Purpose: Who is signed in (GET /v1/account) and the repositories the GitHub App reaches (GET /v1/repositories).
 */

import { z } from 'zod';

import { RepoUrl } from './git.ts';
import { Timestamp } from './primitives.ts';

// GET /v1/account: the signed-in GitHub account, from what sign-in stored. No GitHub call.
export const Account = z.strictObject({
  github: z.strictObject({
    // GitHub's numeric user ID, as decimal digits.
    id: z.string().regex(/^\d+$/),
    login: z.string().min(1),
    // The profile's display name, or the login when it has none.
    name: z.string().min(1),
    // https://avatars.githubusercontent.com/u/<id>?v=4
    avatarUrl: z.url(),
  }),
});

export type Account = z.infer<typeof Account>;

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
