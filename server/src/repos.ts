/**
 * Path: server/src/repos.ts
 * Used by: server/src/git/tools.ts, server/src/prompts/index.ts, server/src/sessions/{projection,sandbox-reads,title,workspace-ready}.ts.
 * Purpose: The session's repository inventory, and the session's short ID that ends its suggested branch names.
 */

import type { StoredRepo } from '@cloud-swe/protocol/storage';

import type { SessionStore } from './session-store.ts';

/**
 * Adds a repo, claimed by `task`, the git_clone call that asks. The first becomes the base; registering the same URL and
 * path again is a no-op, and a different path for a known URL or a taken path is refused.
 */
export function registerRepo(store: SessionStore, url: string, path: string, task: number): void {
  store.transaction(() => {
    const repos = store.repos();
    const known = repos.find((repo) => repo.url === url);

    if (known) {
      if (known.path !== path) throw new Error(`${url} is already checked out at ${known.path}`);

      return;
    }

    if (repos.some((repo) => repo.path === path)) throw new Error(`Path ${path} is already used by another repo`);

    if (repos.length >= 50) throw new Error('Too many repositories');
    store.saveRepos([...repos, { url, path, base: repos.length === 0, cloning: task }]);
  });
}

/** Ends the claim of the git_clone call `task` on the repo it registered, taking the repo back if the clone failed. */
export function settleRepo(store: SessionStore, url: string, task: number, cloned: boolean): void {
  store.transaction(() => {
    const isClaimed = (repo: StoredRepo) => repo.url === url && repo.cloning === task;
    const repos = store.repos();

    store.saveRepos(
      cloned
        ? repos.map((repo) => (isClaimed(repo) ? { ...repo, cloning: undefined } : repo))
        : repos.filter((repo) => !isClaimed(repo)),
    );
  });
}

/** The base repository's owner is the account the sandbox acts for on GitHub, from the next sync on (sandbox/sync.ts). */
export function setBaseRepo(store: SessionStore, url: string): void {
  store.transaction(() => {
    const repos = store.repos();

    if (!repos.some((repo) => repo.url === url)) throw new Error(`${url} is not registered`);
    store.saveRepos(repos.map((repo) => ({ ...repo, base: repo.url === url })));
  });
}

/** The end of the branch name the prompt suggests: `cloud-swe/<slug>-<id>`, with the slug chosen by the agent. */
export const branchSuffix = (sessionId: string) => sessionId.slice(0, 8);
