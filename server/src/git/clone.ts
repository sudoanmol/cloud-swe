import { defaultRepoPath, type InitialRepo } from '@cloud-swe/protocol/git';
import type { z } from 'zod';

import type { GitIdentity } from '../account/github.ts';
import { learnRepo } from '../guidance/repo-files.ts';
import type { StoredRepo, StoredRepos } from '../harness/session-store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import { quote } from '../lib/text.ts';
import type { Sandbox } from '../sandboxes/index.ts';

/** GitHub links commits to the app's bot through this address; the number is the bot account's user ID. */
const BOT_NAME = 'cloud-swe[bot]';
const BOT_EMAIL = '332717987+cloud-swe[bot]@users.noreply.github.com';

type CloneTarget = { url: string; path: string; branch?: string };

type Start = NonNullable<StoredRepo['start']>;

const hasCommit = (clone: string, { commit }: Start) =>
  `git -C ${clone} cat-file -e ${quote(`${commit}^{commit}`)} 2>/dev/null`;

/** Puts a clone that replaces a lost one on the subagent's branch: where it began, or else on GitHub's default branch. */
const onBranch = (start: Start) => [
  // GitHub gives a commit by its ID for a while after its branch is gone.
  `  ${hasCommit('"$staging"', start)} || git -C "$staging" fetch -q origin ${quote(start.commit)} 2>/dev/null || true`,
  `  ! ${hasCommit('"$staging"', start)} || began=${quote(start.commit)}`,
  '  if git -C "$staging" rev-parse -q --verify "${began:-HEAD}" >/dev/null; then',
  `    git -C "$staging" checkout -q --no-track -B ${quote(start.branch)} "\${began:-HEAD}"`,
  // GitHub has no commit at all.
  `  else git -C "$staging" switch -q --orphan ${quote(start.branch)}; fi`,
];

const CO_AUTHOR_HOOK = 'hook.cloud-swe-co-author';

/** Whether a clone script credits a co-author. A replay has only the script it saved, not who was signed in then. */
export const creditsCoAuthor = (script: string) => script.includes(CO_AUTHOR_HOOK);

function coAuthorHook(identity: GitIdentity): string {
  const trailer = `Co-authored-by: ${identity.name} <${identity.email}>`;

  return `#!/bin/sh\nexec git interpret-trailers --in-place --if-exists addIfDifferent --trailer ${quote(trailer)} "$1"`;
}

/**
 * A shell function that gives the checkout in a folder its settings. Nothing in them names that folder, so they still
 * hold once it is moved. The hook keeps the co-author credit on every commit, whatever command the agent commits with. It
 * is also registered as a config-defined hook (Git 2.54+), which still runs when a tool such as husky moves
 * `core.hooksPath`; when both run, `addIfDifferent` adds the line once.
 */
const settings = (identity: GitIdentity | undefined) => [
  // Git fails at once while another command writes the settings, such as the agent's own. The last try says what is wrong.
  'set_config() {',
  '  for _ in $(seq 50); do git config "$@" 2>/dev/null && return; sleep 0.1; done',
  '  git config "$@"',
  '}',
  'settings() (',
  '  cd "./$1"',
  `  set_config user.name ${quote(BOT_NAME)}`,
  `  set_config user.email ${quote(BOT_EMAIL)}`,
  ...(identity
    ? [
        '  mkdir -p .git/hooks',
        `  printf '%s\n' ${quote(coAuthorHook(identity))} > .git/hooks/prepare-commit-msg`,
        '  chmod +x .git/hooks/prepare-commit-msg',
        `  set_config ${CO_AUTHOR_HOOK}.event prepare-commit-msg`,
        // Resolved at commit time: `--git-path` would follow core.hooksPath.
        `  set_config ${CO_AUTHOR_HOOK}.command ${quote('"$(git rev-parse --git-common-dir)/hooks/prepare-commit-msg"')}`,
      ]
    : []),
  ')',
];

/**
 * Everything is single-quoted and inputs are already validated by the protocol schemas. Git needs no credentials set up:
 * the sandbox's provider adds the GitHub App's token to every request to github.com (environments/sync.ts).
 * Cloning is skipped when the checkout exists, so a replay or a retry is harmless; a clone that is still running or was
 * killed leaves no checkout.
 */
export function cloneScript({ start, ...input }: CloneTarget & { identity?: GitIdentity; start?: Start }): string {
  const path = quote(input.path);
  // With a commit to begin at, the branch says nothing, and GitHub may not have it any more.
  const branch = start ? undefined : input.branch;

  return [
    'set -e',
    ...settings(input.identity),
    'staging=',
    `if [ ! -d ${path}/.git ]; then`,
    // Cloned beside the checkout and moved into place whole, with its settings: from then on others use it.
    `  mkdir -p -- "$(dirname -- ${path})"`,
    `  staging=$(mktemp -d ${quote(input.path + '.cloning.')}XXXXXX)`,
    `  trap 'rm -rf "$staging"' EXIT`,
    `  GIT_TERMINAL_PROMPT=0 git clone${branch ? ' --branch ' + quote(branch) : ''} -- ${quote(input.url)} "$staging"`,
    ...(start ? onBranch(start) : []),
    '  settings "$staging"',
    // Another chat in the sandbox may have cloned it meanwhile.
    `  [ -d ${path}/.git ] || mv -T "$staging" ${path} || [ -d ${path}/.git ]`,
    'fi',
    // The checkout was there already, or somebody else's came first.
    `if [ -z "$staging" ] || [ -d "$staging" ]; then settings ${path}; fi`,
    // Also when an earlier run made the clone, whose words nobody read.
    ...(start
      ? [
          `${hasCommit(path, start)} || echo ${quote(`The commit this work began at, ${start.commit}, isn't at GitHub, so this begins at its default branch, if it has one.`)}`,
        ]
      : []),
  ].join('\n');
}

/** The clone command and the directory it runs in. */
export async function prepareClone(host: ToolHost, sandbox: Sandbox, target: CloneTarget) {
  const root = await sandbox.root();
  const start = host.store.repos().repos.find(({ url }) => url === target.url)?.start;

  return { root, script: cloneScript({ ...target, identity: host.credentials.githubIdentity(), start }) };
}

type Repo = z.output<typeof InitialRepo>;

function directory(repo: Repo): string {
  const path = defaultRepoPath(repo.url);

  // The creation request schema already refuses a repository without a usable directory.
  if (path === undefined) throw new Error('Repository has no usable directory name');

  return path;
}

/**
 * The inventory of a session created with a repository. It is the agent's context, not an authorization, and is written
 * with the session, so the session never exists without its repository.
 */
export const initialRepos = (repo: Repo | undefined): StoredRepos =>
  repo ? { baseUrl: repo.url, repos: [{ url: repo.url, path: directory(repo) }] } : { baseUrl: null, repos: [] };

/** As long as a `git_clone` gets. */
export const CLONE_TIMEOUT_SECONDS = 600;

/**
 * The clone in a chat's new sandbox, which is part of its set-up: an agent's first command goes into the repository. It
 * runs once the sandbox has the GitHub App's token, which a private repository needs. It is a detached, unreconciled
 * command, because no tool call owns it. One that fails, or takes longer than `CLONE_TIMEOUT_SECONDS`, is left to the
 * agent's git_clone, which is idempotent. Throws only once `closing` aborts, so that the set-up is done again later.
 */
export async function firstClone(host: ToolHost, sandbox: Sandbox, repo: Repo, closing: AbortSignal): Promise<void> {
  const path = directory(repo);

  try {
    const clone = await prepareClone(host, sandbox, { url: repo.url, path, branch: repo.branch });
    const { promise, resolve: ended } = Promise.withResolvers<void>();

    await sandbox.dispatch(`cd ${quote(clone.root)}\n${clone.script}`, timeoutSignal(10_000), {
      ended,
      signal: AbortSignal.any([closing, timeoutSignal(CLONE_TIMEOUT_SECONDS * 1000)]),
    });
    await promise;
    closing.throwIfAborted();
    await learnRepo(host.store, sandbox, path);
  } catch {
    // The repository stays registered, so the agent knows what to clone.
    closing.throwIfAborted();
  }
}
