/**
 * Path: server/src/git/clone.ts
 * Used by: server/src/git/tools.ts, server/src/sessions/setup.ts.
 * Purpose: Builds the sandbox script that clones a registered repo, makes the app's bot the commit author and credits the signed-in account as co-author, prepares Git access for it, and registers and starts the repo requested at session creation.
 */

import type { GitIdentity } from '@cloud-swe/protocol/credentials';
import { defaultRepoPath, type InitialRepo } from '@cloud-swe/protocol/git';
import type { WorkspaceRecord } from '@cloud-swe/protocol/storage';
import type { z } from 'zod';

import { credentialsStub } from '../env.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { dispatchRemoteCommand, sandboxRoot } from '../sandbox/remote.ts';
import { quote } from '../shell.ts';
import type { KvReader, KvWriter } from '../storage.ts';
import { ensureGitAccess, GIT_HELPER } from './access.ts';
import { registerRepo } from './repos.ts';

/** GitHub links commits to the app's bot through this address; the number is the bot account's user ID. */
const BOT_NAME = 'cloud-swe[bot]';
const BOT_EMAIL = '332717987+cloud-swe[bot]@users.noreply.github.com';

type CloneTarget = { url: string; path: string; branch?: string };

const CO_AUTHOR_HOOK = 'hook.cloud-swe-co-author';

/** Whether a clone script credits a co-author. A replay has only the script it saved, not who was signed in then. */
export const creditsCoAuthor = (script: string) => script.includes(CO_AUTHOR_HOOK);

function coAuthorHook(identity: GitIdentity): string {
  const trailer = `Co-authored-by: ${identity.name} <${identity.email}>`;

  return `#!/bin/sh\nexec git interpret-trailers --in-place --if-exists addIfDifferent --trailer ${quote(trailer)} "$1"`;
}

/**
 * Everything is single-quoted and inputs are already validated by the protocol schemas. The global include holds the
 * session's remote helper, and a GitHub checkout's `origin` names it, so every later `git fetch` and `git push` there
 * goes through the session's proxy while `git remote -v` still shows github.com, which is where `gh` looks.
 * Cloning is skipped when the checkout exists, so a replay or a retry is harmless; a clone that is still running or was
 * killed leaves no checkout.
 * The hook keeps the co-author credit on every commit, whatever command the agent commits with. It is also registered as
 * a config-defined hook (Git 2.54+), which still runs when a tool such as husky moves `core.hooksPath`; when both run,
 * `addIfDifferent` adds the line once.
 */
export function cloneScript(input: CloneTarget & { configPath: string; identity?: GitIdentity }): string {
  const path = quote(input.path);
  const hooks = `${input.path}/.git/hooks`;
  // Other hosts are public and cloned directly.
  const helper = input.url.startsWith('https://github.com/') ? `remote.origin.vcs ${GIT_HELPER}` : undefined;

  return [
    'set -e',
    // Replaces only this include, never the other includes the sandbox's global config holds.
    `git config --global --fixed-value --replace-all include.path ${quote(input.configPath)} ${quote(input.configPath)}`,
    `if [ ! -d ${path}/.git ]; then`,
    // Cloned beside the checkout and moved into place whole, so a clone still running never looks done.
    `  mkdir -p -- "$(dirname -- ${path})"`,
    `  staging=$(mktemp -d ${quote(input.path + '.cloning.')}XXXXXX)`,
    `  trap 'rm -rf "$staging"' EXIT`,
    `  GIT_TERMINAL_PROMPT=0 git clone${helper ? ` -c ${helper.replace(' ', '=')}` : ''}${input.branch ? ' --branch ' + quote(input.branch) : ''} -- ${quote(input.url)} "$staging"`,
    `  [ -d ${path}/.git ] || mv -T "$staging" ${path}`,
    'fi',
    // Also a checkout made before the helper existed.
    ...(helper ? [`git -C ${path} config ${helper}`] : []),
    `git -C ${path} config user.name ${quote(BOT_NAME)}`,
    `git -C ${path} config user.email ${quote(BOT_EMAIL)}`,
    ...(input.identity
      ? [
          `mkdir -p ${quote(hooks)}`,
          `printf '%s\n' ${quote(coAuthorHook(input.identity))} > ${quote(`${hooks}/prepare-commit-msg`)}`,
          `chmod +x ${quote(`${hooks}/prepare-commit-msg`)}`,
          `git -C ${path} config ${CO_AUTHOR_HOOK}.event prepare-commit-msg`,
          // Resolved at commit time: the checkout path is relative, and `--git-path` would follow core.hooksPath.
          `git -C ${path} config ${CO_AUTHOR_HOOK}.command ${quote('"$(git rev-parse --git-common-dir)/hooks/prepare-commit-msg"')}`,
        ]
      : []),
  ].join('\n');
}

/**
 * Makes the sandbox's Git access current and builds the clone command and the directory it runs in; undefined when Git
 * access is unavailable.
 */
export async function prepareClone(host: ToolHost, workspace: WorkspaceRecord, target: CloneTarget) {
  const root = await sandboxRoot(host.env, workspace);
  let configPath: string;

  try {
    configPath = await ensureGitAccess(host, workspace, root);
  } catch {
    return undefined;
  }

  const identity = await credentialsStub(host.env).githubIdentity();

  return { root, script: cloneScript({ ...target, configPath, identity }) };
}

type Repo = z.output<typeof InitialRepo>;

function directory(repo: Repo): string {
  const path = defaultRepoPath(repo.url);

  // The creation request schema already refuses a repository without a usable directory.
  if (path === undefined) throw new Error('Repository has no usable directory name');

  return path;
}

/**
 * Registration is the session's inventory and the agent's context, not the proxy's authorization; it joins the
 * transaction that writes the session so the session never exists without its repository.
 */
export async function registerInitialRepo(storage: KvReader & KvWriter, repo: Repo): Promise<void> {
  await registerRepo(storage, repo.url, directory(repo));
}

/**
 * The clone is a detached, unreconciled command, because no Pi task exists yet: if it does not finish, the
 * agent's git_clone is idempotent and completes it.
 */
export async function startInitialClone(host: ToolHost, repo: Repo): Promise<void> {
  try {
    const workspace = await toolWorkspace(host);
    const clone = await prepareClone(host, workspace, { url: repo.url, path: directory(repo), branch: repo.branch });

    if (clone) {
      await dispatchRemoteCommand(
        host.env,
        workspace,
        `cd ${quote(clone.root)}\n${clone.script}`,
        AbortSignal.timeout(10_000),
      );
    }
  } catch {
    // The repo stays registered; the agent can clone it with git_clone.
  }
}
