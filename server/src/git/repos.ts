/**
 * Path: server/src/git/repos.ts
 * Used by: server/src/git/{access,clone,tools}.ts, server/src/prompts/index.ts, server/src/sessions/{projection,sandbox-reads,thread,title,workspace-ready}.ts.
 * Purpose: The session's repository inventory in Thread storage, and the session's short ID that ends its suggested branch names.
 */

import { type StoredRepo, StoredRepos } from '@cloud-swe/protocol/storage';

import { type KvReader, type KvWriter, readParsed } from '../storage.ts';

const KEY = 'repos';

const EMPTY: StoredRepos = { repos: [], baseUrl: null };

async function readStored(storage: KvReader): Promise<StoredRepos> {
  return (await readParsed(storage, KEY, StoredRepos)) ?? EMPTY;
}

export async function readRepos(storage: KvReader): Promise<StoredRepo[]> {
  const { repos, baseUrl } = await readStored(storage);

  return repos.map((repo) => ({ ...repo, base: repo.url === baseUrl }));
}

/**
 * Adds a repo and returns whether it was new. The first becomes the base; re-registering the same URL and path is a
 * no-op, and a different path for a known URL or a taken path is refused.
 */
export async function registerRepo(storage: KvReader & KvWriter, url: string, path: string): Promise<boolean> {
  const { repos, baseUrl } = await readStored(storage);
  const known = repos.find((repo) => repo.url === url);

  if (known) {
    if (known.path !== path) throw new Error(`${url} is already checked out at ${known.path}`);

    return false;
  }

  if (repos.some((repo) => repo.path === path)) throw new Error(`Path ${path} is already used by another repo`);
  const next = [...repos, { url, path }];

  if (next.length > 50) throw new Error('Too many repositories');
  await storage.put(KEY, StoredRepos.parse({ repos: next, baseUrl: baseUrl ?? url }));

  return true;
}

/** Removes a repo, promoting the first remaining one to base if it was the base. */
export async function unregisterRepo(storage: KvReader & KvWriter, url: string): Promise<void> {
  const { repos, baseUrl } = await readStored(storage);
  const next = repos.filter((repo) => repo.url !== url);
  const nextBase = baseUrl === url ? (next[0]?.url ?? null) : baseUrl;
  await storage.put(KEY, StoredRepos.parse({ repos: next, baseUrl: nextBase }));
}

/** Base is context only: it changes no authorization. */
export async function setBaseRepo(storage: KvReader & KvWriter, url: string): Promise<void> {
  const { repos } = await readStored(storage);

  if (!repos.some((repo) => repo.url === url)) throw new Error(`${url} is not registered`);
  await storage.put(KEY, StoredRepos.parse({ repos, baseUrl: url }));
}

/** The end of the branch name the prompt suggests: `cloud-swe/<slug>-<id>`, with the slug chosen by the agent. */
export const branchSuffix = (sessionId: string) => sessionId.slice(0, 8);
