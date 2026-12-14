/**
 * Path: server/src/git/tools.ts
 * Used by: server/src/tools/registry.ts.
 * Purpose: The git_clone and git_set_base_repo tools.
 */

import { BranchName, defaultRepoPath, RepoPath, RepoUrl } from '@cloud-swe/protocol/git';
import { ShellInput } from '@cloud-swe/protocol/tools';
import { Type } from '@earendil-works/pi-ai';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';

import { readCommand } from '../sandbox/command-records.ts';
import { executeCommand } from '../sandbox/commands.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { text } from '../tool-result.ts';
import { prepareClone } from './clone.ts';
import { registerRepo, setBaseRepo, unregisterRepo } from './repos.ts';

const CLONE_TIMEOUT_SECONDS = 600;

// Set while a git_clone call that registered its repository runs, so a replay of it knows the registration is its own.
const addedKey = (taskId: number) => `git-clone-added:${taskId}`;

const cloneSchema = Type.Object({
  url: Type.String({ description: 'https URL of the repository, e.g. https://github.com/owner/repo' }),
  branch: Type.Optional(Type.String({ description: 'Branch to check out; the default branch if omitted' })),
  path: Type.Optional(Type.String({ description: 'Directory to clone into; defaults to the repository name' })),
});

export function repoTools(host: ToolHost): ToolRegistration[] {
  const clone = defineTool({
    name: 'git_clone',
    description:
      'Clone a public or private GitHub repository, or any public https repository, into the sandbox and register it for this session. ' +
      'GitHub clones, fetches and pushes use the session proxy, so do not configure credentials.',
    parameters: cloneSchema,
    // The clone is idempotent: an existing checkout is skipped, and the command reattaches by task.
    replay: 'safe',
    async execute(args, api, context) {
      const url = RepoUrl.safeParse(args.url);
      const branch = args.branch === undefined ? undefined : BranchName.safeParse(args.branch);

      const path = RepoPath.safeParse(args.path ?? (url.success ? defaultRepoPath(url.data) : ''));

      if (!url.success) return text('Invalid repository URL: use a plain https URL without credentials', true);

      if (branch && !branch.success) return text('Invalid branch name', true);

      if (!path.success)
        return text('Invalid path: use a relative path of letters, digits, dot, dash and underscore', true);

      const workspace = await toolWorkspace(host);
      const added = addedKey(api.taskId);
      let ours: boolean;

      try {
        ours = await host.storage.transaction(async (tx) => {
          if (await registerRepo(tx, url.data, path.data)) {
            await tx.put(added, true);

            return true;
          }

          return (await tx.get(added)) === true;
        });
      } catch (error) {
        return text(error instanceof Error ? error.message : 'Cannot register repository', true);
      }

      const clone = await prepareClone(host, workspace, { url: url.data, path: path.data, branch: branch?.data });

      if (!clone) {
        await host.storage.transaction(async (tx) => {
          if (ours) await unregisterRepo(tx, url.data);
          await tx.delete(added);
        });

        return text('Git access is unavailable on this server', true);
      }

      // A replay reattaches to the command it saved, whose script may name a co-author who has since changed.
      const saved = await readCommand(host.storage, api.taskId);
      const script = saved ? ShellInput.parse(JSON.parse(saved.intent)).command : clone.script;
      let output = '';

      const result = await executeCommand(
        host,
        workspace,
        api,
        script,
        {
          cwd: clone.root,
          timeout: CLONE_TIMEOUT_SECONDS,
          onOutput: (chunk) => {
            output = (output + chunk).slice(-4000);
          },
        },
        context,
      );

      // An unresolved outcome may still be a clone that finishes, so only a definite failure takes back the registration
      // this call made.
      const failed = result.ok ? result.value.exitCode !== 0 : result.error.code !== 'unknown';

      await host.storage.transaction(async (tx) => {
        if (failed && ours) await unregisterRepo(tx, url.data);
        await tx.delete(added);
      });

      if (!result.ok || result.value.exitCode !== 0)
        return text(`Clone failed${result.ok ? '' : ': ' + result.error.message}\n${output}`, true);

      const note = clone.identity ? '' : ' Nobody has signed in yet, so commits have no co-author.';

      return text(`Cloned ${url.data} into ${path.data}.${note}\n${output}`.trim());
    },
  });

  const setBase = defineTool({
    name: 'git_set_base_repo',
    description: "Choose which registered repository is the session's base (the default one for context).",
    parameters: Type.Object({ url: Type.String({ description: 'URL of an already cloned repository' }) }),
    replay: 'safe',
    async execute(args) {
      const url = RepoUrl.safeParse(args.url);

      if (!url.success) return text('Invalid repository URL', true);

      try {
        await host.storage.transaction((tx) => setBaseRepo(tx, url.data));
      } catch (error) {
        return text(error instanceof Error ? error.message : 'Cannot change base repository', true);
      }

      return text(`Base repository is now ${url.data}`);
    },
  });

  return [clone, setBase];
}
