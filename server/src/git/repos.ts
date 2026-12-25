import type { SessionStore, StoredRepo } from '../harness/session-store.ts';

/**
 * Adds a repo, claimed by `call`, the git_clone call that asks. The first becomes the base; registering the same URL and
 * path again is a no-op, and a different path for a known URL or a taken path is refused.
 */
export function registerRepo(store: SessionStore, url: string, path: string, call: string): void {
  store.transaction(() => {
    const { baseUrl, repos } = store.repos();
    const known = repos.find((repo) => repo.url === url);

    if (known) {
      if (known.path !== path) throw new Error(`${url} is already checked out at ${known.path}`);

      return;
    }

    if (repos.some((repo) => repo.path === path)) throw new Error(`Path ${path} is already used by another repo`);

    if (repos.length >= 50) throw new Error('Too many repositories');
    store.saveRepos({ baseUrl: baseUrl ?? url, repos: [...repos, { url, path, cloning: call }] });
  });
}

/**
 * Ends the claim of the git_clone call `call` on the repo it registered. A failed clone takes the repo back, and the first
 * one left becomes the base in its place. One that is there stays, whichever chat in the sandbox claimed it: the other
 * one's clone may fail, because this one got there first, or have failed before.
 */
export function settleRepo(store: SessionStore, { url, path }: StoredRepo, call: string, cloned: boolean): void {
  store.transaction(() => {
    const isClaimed = (repo: StoredRepo) => repo.url === url && repo.cloning === call;
    const { baseUrl, repos } = store.repos();

    if (cloned) {
      const settled = repos.map((repo) => (repo.url === url && repo.cloning !== undefined ? { url, path } : repo));
      const isKnown = repos.some((repo) => repo.url === url);

      return store.saveRepos({ baseUrl: baseUrl ?? url, repos: isKnown ? settled : [...repos, { url, path }] });
    }

    const left = repos.filter((repo) => !isClaimed(repo));
    const hasBase = left.some((repo) => repo.url === baseUrl);

    return store.saveRepos({ baseUrl: hasBase ? baseUrl : (left[0]?.url ?? null), repos: left });
  });
}

/** The base repository's owner is the account the sandbox acts for on GitHub, from the next sync on (environments/sync.ts). */
export function setBaseRepo(store: SessionStore, url: string): void {
  store.transaction(() => {
    const { repos } = store.repos();

    if (!repos.some((repo) => repo.url === url)) throw new Error(`${url} is not registered`);
    store.saveRepos({ baseUrl: url, repos });
  });
}

/** The branch a subagent works on, in its own clone and in its parent's. */
export function subagentBranch(title: string, sessionId: string): string {
  const slug = title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replaceAll(/^-|-$/g, '');

  return `subagent/${slug ? `${slug}-` : ''}${branchSuffix(sessionId)}`;
}

/** The end of the branch name the prompt suggests: `cloud-swe/<slug>-<id>`, with the slug chosen by the agent. */
export const branchSuffix = (sessionId: string) => sessionId.slice(0, 8);
