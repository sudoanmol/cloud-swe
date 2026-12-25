import { posix } from 'node:path';

import { readCommand } from '../commands/records.ts';
import { runCommand } from '../commands/run.ts';
import { ShellInput } from '../commands/supervisor.ts';
import { decode } from '../db/state.ts';
import { learnRepo } from '../guidance/repo-files.ts';
import { TAKEN, type Worktree } from '../harness/session-store.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import type { ToolCallContext } from '../harness/tools.ts';
import { quote } from '../lib/text.ts';
import { subagentBranch } from './repos.ts';

const COPY_TIMEOUT_SECONDS = 1800;
// What a copy leaves free on the disk.
const SPARE_KB = 512 * 1024;
const MADE = 'made';
/** The name of the commit with what a subagent's parent had not committed, and the rest of its message. */
export const SNAPSHOT = 'The uncommitted work of the agent that made this branch.';
const SNAPSHOT_MESSAGE = `${SNAPSHOT} Never push this commit.`;

type Paths = { clone: string; path: string; branch: string };

/** For a script in a copy of a checkout: no hook of the clone's runs, whatever Git calls them for. */
export const WITHOUT_HOOKS = 'git() { command git -c core.hooksPath=/dev/null "$@"; }';

/**
 * Has a subagent's branch, which is checked out, begin with a commit of what its parent had not committed: changed,
 * staged, deleted and untracked files. So the subagent's own work stays apart from it. The files stay as they are. Sets
 * `work` to 1 when there was any. The script must end at the first error.
 */
export const snapshot = (branch: string) => [
  'git reset -q',
  'git add -A',
  'tree=$(git write-tree)',
  'work=0',
  'if [ "$tree" != "$(git rev-parse \'HEAD^{tree}\')" ]; then',
  '  work=1',
  `  commit=$(git commit-tree "$tree" -p HEAD -m ${quote(SNAPSHOT_MESSAGE)})`,
  // First, so that a script that runs again after a crash knows of the commit.
  `  git update-ref ${quote(TAKEN + branch)} "$commit"`,
  '  git reset -q "$commit"',
  'fi',
];

const removal = ({ clone, path, branch }: Paths) =>
  `rm -rf ${quote(path)}; cd ${quote(clone)}; git worktree prune; git update-ref -d ${quote(TAKEN + branch)}; git branch -qD ${quote(branch)}`;

/**
 * Makes a worktree with every file of the clone as it is: changed, untracked and ignored ones too, with their times, so
 * that builds stay fresh. Git compares only in the copy, so the clone's files, index and stash are never touched. What
 * wasn't committed becomes the branch's first commit. Says `made`, and whether there was such work.
 */
export const worktreeScript = (paths: Paths) => {
  const [clone, path, branch] = [quote(paths.clone), quote(paths.path), quote(paths.branch)];
  // One folder's path can be the start of another's.
  const moved = `s#${paths.clone.replaceAll(/[^\w/-]/g, '\\$&')}([^A-Za-z0-9._-]|$)#${paths.path}\\1#g`;
  return [
    'set -euo pipefail',
    'exec 2>&1',
    WITHOUT_HOOKS,
    `cd -- ${clone}`,
    "git rev-parse -q --verify HEAD >/dev/null || { echo 'Your clone has no commit yet, which a worktree needs'; exit 1; }",
    `[ ! -e ${path} ] || { echo 'There is a folder of that name already'; exit 1; }`,
    // One copy at a time, or several would count on the same free space.
    'exec 9<.git && flock 9',
    // `du` fails when a program that still runs takes a file away meanwhile, and has the sum all the same.
    'needed=$({ du -sk --exclude=./.git . 2>/dev/null || true; } | cut -f1)',
    `free=$(($(df --output=avail -k . | tail -1) - ${SPARE_KB}))`,
    '[ "$needed" -le "$free" ] || { echo "The disk has too little room for a copy of your checkout: it takes $((needed / 1024)) MB, and $((free > 0 ? free / 1024 : 0)) MB can be used"; exit 1; }',
    // Also when the command is stopped. That kills its process group after 2 seconds, so the removal has a group of its own.
    `trap ${quote(`setsid -w sh -c ${quote(removal(paths))} >/dev/null 2>&1`)} EXIT`,
    "trap 'exit 143' TERM",
    `git worktree add -q --no-checkout -b ${branch} ${path} HEAD`,
    // Here too a file may be gone. Any other error is one.
    `{ find . -mindepth 1 -maxdepth 1 ! -name .git -print0 | LC_ALL=C xargs -0r cp -a --reflink=auto -t ${path} 2>&1 || [ $? = 123 ]; } |`,
    "  { ! grep -v 'No such file or directory'; }",
    `cd -- ${path}`,
    // Of a submodule, or of a worktree inside the clone. It would lead Git back to the original.
    'find . -mindepth 2 -name .git -type f -delete',
    // The programs of a Python environment name its folder, and would run the original's code.
    "find . -name pyvenv.cfg -type f -printf '%h\\0' | while IFS= read -r -d '' env; do",
    `  { grep -rlIZF --exclude=.git -- ${clone} "$env" || true; } | xargs -0r sed -i -E ${quote(moved)}`,
    'done',
    ...snapshot(paths.branch),
    'trap - EXIT',
    `echo "${MADE} $work"`,
  ].join('\n');
};

/** The base repository's clone and a worktree of it for this call, by their paths from the home folder. */
function planned({ store }: ToolHost, title: string, operationId: string): Omit<Worktree, 'hasSnapshot'> {
  const { baseUrl, repos } = store.repos();
  const clone = repos.find(({ url }) => url === baseUrl)?.path;

  if (!clone) throw new Error('A worktree needs a base repository: clone one with `git_clone` first');
  const branch = subagentBranch(title, operationId);

  // Beside the clone, so that a path to a folder next to it still works, and nothing that looks through the clone sees it.
  return { clone, path: `${clone}-${posix.basename(branch)}`, branch };
}

/**
 * Makes the worktree a subagent works in, as part of the call `asking`. One that runs again finds the
 * command it started. Throws what to tell the agent when there can be none, and leaves nothing of it then.
 */
export async function makeWorktree(
  host: ToolHost,
  { title, operationId, asking }: { title: string; operationId: string; asking: ToolCallContext },
): Promise<Worktree> {
  const plan = planned(host, title, operationId);
  const sandbox = await toolWorkspace(host, asking.signal);
  const home = await sandbox.root();
  const saved = readCommand(host.store, asking.ref);

  const input = saved
    ? decode(ShellInput, saved.intent)
    : { command: worktreeScript(absolute(home, plan)), cwd: home, timeoutSeconds: COPY_TIMEOUT_SECONDS };

  const { progress, failure } = await runCommand(host, sandbox, input, asking, {
    warn: () => {},
    onProgress: () => {},
  });
  const output = progress?.output.trim() ?? '';
  const [state, work] = output.split('\n').at(-1)?.split(' ') ?? [];

  if (failure !== undefined || state !== MADE)
    throw new Error(`The worktree could not be made. ${failure ?? output.slice(-1000)}`.trim());

  await learnRepo(host.store, sandbox, plan.path).catch(() => undefined);

  return { ...plan, hasSnapshot: work === '1' };
}

const absolute = (home: string, { clone, path, branch }: Paths) => ({
  clone: posix.join(home, clone),
  path: posix.join(home, path),
  branch,
});

/** Removes a worktree whose subagent could not be made after all. */
export async function dropWorktree(host: ToolHost, worktree: Worktree) {
  const sandbox = await toolWorkspace(host);
  await sandbox.exec(removal(absolute(await sandbox.root(), worktree)), 60_000);
}
