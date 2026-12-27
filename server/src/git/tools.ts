import { BranchName, defaultRepoPath, RepoPath, RepoUrl } from '@cloud-swe/protocol/git';
import { z } from 'zod';

import { readCommand } from '../commands/records.ts';
import { runCommand } from '../commands/run.ts';
import type { ShellProgress } from '../commands/supervisor.ts';
import { otherAccountNote } from '../environments/sync.ts';
import { learnRepo } from '../guidance/repo-files.ts';
import type { Diagnostic } from '../harness/entries.ts';
import { keepLines } from '../harness/output.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool, type Tool } from '../harness/tools.ts';
import { text } from '../lib/tool-result.ts';
import { creditsCoAuthor, prepareClone } from './clone.ts';
import { clonesIn, dropRepo, keepRepo, registerRepo, setBaseRepo } from './repos.ts';

const CLONE_TIMEOUT_SECONDS = 600;

const cloneSchema = z.object({
  url: z.string().describe('https URL of the repository, e.g. https://github.com/owner/repo'),
  branch: z.string().optional().describe('Branch to check out; the default branch if omitted'),
  path: z.string().optional().describe('Directory to clone into; defaults to the repository name'),
});

/** What to clone and where, or what is wrong with the arguments. */
function cloneTarget(args: z.output<typeof cloneSchema>): { url: string; branch?: string; path: string } | string {
  const url = RepoUrl.safeParse(args.url);

  if (!url.success) return 'Invalid repository URL: use a plain https URL without credentials';
  const branch = BranchName.optional().safeParse(args.branch);

  if (!branch.success) return 'Invalid branch name';
  const path = RepoPath.safeParse(args.path ?? defaultRepoPath(url.data));

  if (!path.success) return 'Invalid path: use a relative path of letters, digits, dot, dash and underscore';

  return { url: url.data, branch: branch.data, path: path.data };
}

const hasSucceeded = (progress: ShellProgress | undefined) =>
  progress?.kind === 'exited' && progress.termination === 'exit' && progress.exitCode === 0;

/** Forgets a repository that certainly wasn't cloned, unless another chat in the sandbox has made a clone of it meanwhile. */
async function takeBack({ store, workspaces }: ToolHost, target: { url: string; path: string }) {
  const place = store.place();
  const { sandbox } = place ? await workspaces.running(place.sessionId, place.workspaceId) : {};
  const found = sandbox && (await clonesIn(sandbox, [target]).catch(() => undefined));

  if (!found?.length) dropRepo(store, target.url);
}

export const cloneTool = (host: ToolHost): Tool =>
  defineTool({
    name: 'git_clone',
    description:
      'Clone a public or private GitHub repository, or any public https repository, into the sandbox and register it for this session. ' +
      "GitHub access is already set up, so do not configure credentials. Private repositories work only for the account the session acts for, the base repository's owner.",
    parameters: cloneSchema,
    // The clone is idempotent: an existing checkout is skipped, and a call that runs again finds its command.
    replay: 'safe',
    async execute(args, call) {
      const target = cloneTarget(args);

      if (typeof target === 'string') return text(target, true);
      const { url, path } = target;

      // Of a call that runs again, the command that it started says so.
      let isOurs = readCommand(host.store, call.ref) !== undefined;

      /** Another call's registration stays, whatever became of this one. */
      const settle = async (cloned: boolean) => {
        if (cloned) keepRepo(host.store, target);
        else if (isOurs) await takeBack(host, target);
      };

      // Only before the command is saved: an outage in a replay can't take back a clone that already ran.
      const plan = async () => {
        try {
          const sandbox = await toolWorkspace(host, call.signal);
          // Only now: the wait may be long, and a stop of the server in it would leave a repository that isn't there.
          isOurs = registerRepo(host.store, url, path);
          const { script, root } = await prepareClone(host, sandbox, target);

          return { sandbox, input: { command: script, cwd: root, timeoutSeconds: CLONE_TIMEOUT_SECONDS } };
        } catch (error) {
          await settle(false);
          throw error;
        }
      };

      const show = (output: string) => keepLines(output, 'tail', { bytes: 4000, lines: 100 }).text;

      const diagnostics: Diagnostic[] = [];

      const { progress, failure } = await runCommand(host, plan, call, {
        warn: (diagnostic) => diagnostics.push(diagnostic),
        onProgress: (seen) => call.progress({ output: show(seen.output) }),
      });

      const output = show(progress?.output ?? '');
      const isCloned = hasSucceeded(progress);
      const saved = readCommand(host.store, call.ref);
      // An unresolved outcome may still be a clone that finishes, so only a definite failure takes back the registration
      // this call made. A call refused before it saved a command, as when another command is unresolved, ran nothing.
      const failed = !isCloned && (failure === undefined || !saved);

      await settle(!failed);

      if (!isCloned) {
        const why = failed ? otherAccountNote(host.store, url) : undefined;
        const ended = progress?.kind === 'exited' && progress.termination !== 'exit' ? progress.termination : undefined;
        const reason = failure ?? (ended && `Remote command ${ended}`);

        return {
          output: `Clone failed${reason ? `: ${reason}` : ''}\n${output}\n${why ?? ''}`.trim(),
          isError: true,
          diagnostics,
        };
      }

      // Before the next answer, so the model starts on the repository with its instructions. Without them it goes on.
      await toolWorkspace(host, call.signal)
        .then((sandbox) => learnRepo(host.store, sandbox, path))
        .catch(() => undefined);
      // The script says who was signed in when it was sent.
      const note =
        saved && creditsCoAuthor(saved.intent) ? '' : ' Nobody has signed in yet, so commits have no co-author.';

      return { output: `Cloned ${url} into ${host.store.fromHome(path)}.${note}\n${output}`.trim(), diagnostics };
    },
  });

/** The base goes for the whole sandbox, and is what the parent works on, so a subagent has no such tool. */
export const baseRepoTool = (host: ToolHost): Tool =>
  defineTool({
    name: 'git_set_base_repo',
    description:
      "Choose which registered repository is the session's base: the default one for context, and the one whose owner git and gh act for, so private repositories of another owner stop being reachable.",
    parameters: z.object({ url: z.string().describe('URL of an already cloned repository') }),
    replay: 'safe',
    execute(args) {
      const url = RepoUrl.safeParse(args.url);

      if (!url.success) return text('Invalid repository URL', true);

      try {
        setBaseRepo(host.store, url.data);
      } catch (error) {
        return text(error instanceof Error ? error.message : 'Cannot change base repository', true);
      }

      return text(`Base repository is now ${url.data}`);
    },
  });
