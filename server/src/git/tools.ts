import { BranchName, defaultRepoPath, RepoPath, RepoUrl } from '@cloud-swe/protocol/git';
import { z } from 'zod';

import { readCommand } from '../commands/records.ts';
import { runCommand } from '../commands/run.ts';
import { ShellInput, type ShellProgress } from '../commands/supervisor.ts';
import { decode } from '../db/state.ts';
import { otherAccountNote } from '../environments/sync.ts';
import { learnRepo } from '../guidance/repo-files.ts';
import { callKey, type Diagnostic } from '../harness/entries.ts';
import { keepLines } from '../harness/output.ts';
import { isSubagent } from '../harness/threads.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool, type Tool } from '../harness/tools.ts';
import { text } from '../lib/tool-result.ts';
import { creditsCoAuthor, prepareClone } from './clone.ts';
import { registerRepo, setBaseRepo, settleRepo } from './repos.ts';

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

export function repoTools(host: ToolHost): Tool[] {
  const clone = defineTool({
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
      const sandbox = await toolWorkspace(host, call.signal);

      try {
        registerRepo(host.store, url, path, callKey(call.ref));
      } catch (error) {
        return text(error instanceof Error ? error.message : 'Cannot register repository', true);
      }

      /** Ends this call's claim on the repository; a clone known not to have happened takes its registration back. */
      const settle = (cloned: boolean) => settleRepo(host.store, target, callKey(call.ref), cloned);

      // A replay reattaches to the command it saved, with that command's own script and directory: it prepares nothing
      // again, so an outage now can't take back a clone that already ran, and a co-author who has since changed can't
      // change the script.
      const saved = readCommand(host.store, call.ref);

      const planned = async () => {
        if (saved) return decode(ShellInput, saved.intent);

        try {
          const { script, root } = await prepareClone(host, sandbox, target);

          return { command: script, cwd: root, timeoutSeconds: CLONE_TIMEOUT_SECONDS };
        } catch (error) {
          settle(false);
          throw error;
        }
      };

      const clone = await planned();
      const show = (output: string) => keepLines(output, 'tail', { bytes: 4000, lines: 100 }).text;

      const diagnostics: Diagnostic[] = [];

      const { progress, failure } = await runCommand(host, sandbox, clone, call, {
        warn: (diagnostic) => diagnostics.push(diagnostic),
        onProgress: (seen) => call.progress({ output: show(seen.output) }),
      });

      const output = show(progress?.output ?? '');
      const isCloned = hasSucceeded(progress);
      // An unresolved outcome may still be a clone that finishes, so only a definite failure takes back the registration
      // this call made. A call refused before it saved a command, as when another command is unresolved, ran nothing.
      const failed = !isCloned && (failure === undefined || !readCommand(host.store, call.ref));

      settle(!failed);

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
      await learnRepo(host.store, sandbox, path).catch(() => undefined);
      const note = creditsCoAuthor(clone.command) ? '' : ' Nobody has signed in yet, so commits have no co-author.';

      return { output: `Cloned ${url} into ${host.store.fromHome(path)}.${note}\n${output}`.trim(), diagnostics };
    },
  });

  const setBase = defineTool({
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

  // The base goes for the whole sandbox, and is what the parent works on.
  return isSubagent(host.store) ? [clone] : [clone, setBase];
}
