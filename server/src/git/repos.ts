import { posix } from 'node:path';

import type { SessionStore, StoredRepo } from '../harness/session-store.ts';
import { quote } from '../lib/text.ts';
import type { Sandbox } from '../sandboxes/index.ts';

/**
 * Adds a repo, before it is cloned: the base says which account the clone acts for. The first becomes the base. Registering
 * the same URL and path again changes nothing, and a different path for a known URL or a taken path is refused. Returns
 * whether it is new.
 */
export function registerRepo(store: SessionStore, url: string, path: string): boolean {
  return store.transaction(() => {
    const { baseUrl, repos } = store.repos();
    const known = repos.find((repo) => repo.url === url);

    if (known) {
      if (known.path !== path) throw new Error(`${url} is already checked out at ${known.path}`);

      return false;
    }

    if (repos.some((repo) => repo.path === path)) throw new Error(`Path ${path} is already used by another repo`);

    if (repos.length >= 50) throw new Error('Too many repositories');
    store.saveRepos({ baseUrl: baseUrl ?? url, repos: [...repos, { url, path }] });

    return true;
  });
}

/** Registers a repo whose clone is there, unless it is. Another chat's clone of it may have failed meanwhile. */
export function keepRepo(store: SessionStore, { url, path }: StoredRepo): void {
  store.transaction(() => {
    const { baseUrl, repos } = store.repos();
    if (!repos.some((repo) => repo.url === url))
      store.saveRepos({ baseUrl: baseUrl ?? url, repos: [...repos, { url, path }] });
  });
}

/** Forgets a repo that has no clone. The first one left becomes the base in its place. */
export function dropRepo(store: SessionStore, url: string): void {
  store.transaction(() => {
    const { baseUrl, repos } = store.repos();
    const left = repos.filter((repo) => repo.url !== url);
    const hasBase = left.some((repo) => repo.url === baseUrl);
    store.saveRepos({ baseUrl: hasBase ? baseUrl : (left[0]?.url ?? null), repos: left });
  });
}

/** Those of the repos whose clone is in the sandbox. One that is still being made isn't: it is moved into place whole. */
export async function clonesIn(sandbox: Sandbox, repos: readonly StoredRepo[]): Promise<StoredRepo[]> {
  const home = await sandbox.root();
  const looks = repos.map(({ path }, at) => `[ ! -d ${quote(posix.join(home, path, '.git'))} ] || echo "clone ${at}"`);
  const { exitCode, stdout } = await sandbox.exec([...looks, 'exit 0'].join('\n'), 10_000);

  if (exitCode !== 0) throw new Error('The clones could not be looked for');
  const said = new Set(stdout.split('\n'));

  return repos.filter((_, at) => said.has(`clone ${at}`));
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
export function subagentBranch(title: string, id: string): string {
  const slug = title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replaceAll(/^-|-$/g, '');

  return `subagent/${slug ? `${slug}-` : ''}${branchSuffix(id)}`;
}

/** The end of the branch name the prompt suggests: `cloud-swe/<slug>-<id>`, with the slug chosen by the agent. */
export const branchSuffix = (sessionId: string) => sessionId.slice(0, 8);
