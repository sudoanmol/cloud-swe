import { posix } from 'node:path';

import { envFilePath, syncSandbox } from '../environments/sync.ts';
import { Inputs } from '../harness/inputs.ts';
import { quoted } from '../harness/said.ts';
import { SessionStore, type StoredRepo } from '../harness/session-store.ts';
import { Transcript } from '../harness/store.ts';
import { thread, waitsFor } from '../harness/threads.ts';
import { through } from '../harness/tool-call.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { timeoutSignal, untilAborted } from '../lib/concurrency.ts';
import { logFault, renderMessage } from '../lib/errors.ts';
import { quote } from '../lib/text.ts';
import { platformPath, type Sandbox } from '../sandboxes/index.ts';
import { FileError, MAX_TRANSFER_BYTES } from '../sandboxes/provider.ts';
import { atLastCommit, IN_COPY } from './worktree.ts';

// Commits go between an agent's sandbox and its subagent's as a Git bundle: a file with the commits that
// GitHub's default branch doesn't have. Neither sandbox reaches the other, and a subagent can't push.

const PACK_MS = 60_000;
// Packing takes this long at most, once for all commits and once for the new ones alone.
const BUNDLE_SECONDS = 25;
// Git may read every file.
const START_MS = 300_000;
const LISTED_COMMITS = 20;
const LISTED_PATHS = 5;
// Of a list with a path on each line, the first few and how many more there are, on one line.
const FIRST_PATHS = `awk 'NR <= ${LISTED_PATHS} { printf "%s%s", (NR > 1 ? ", " : ""), $0 } END { if (NR > ${LISTED_PATHS}) printf ", and %d more", NR - ${LISTED_PATHS} }'`;
// Bringing commits home takes this long at most, or the report would wait for a sandbox that doesn't answer.
const HANDOVER_MS = 300_000;
const FAILURE_CHARS = 1000;

// Where a copy of a sandbox keeps the branches it came with, so that they don't count as the subagent's work.
const COPIED = 'refs/cloud-swe/copied';
// Where a clone keeps what each branch of a subagent's was at when it came, to see whether the agent committed on it.
const BROUGHT = 'refs/cloud-swe/brought';

/** The newest work in a clone, and what GitHub's default branch doesn't have of it. */
type Packed = {
  commit: string;
  /** The name the bundle has the commit under. */
  ref: string;
  /** Undefined when there is nothing new. */
  bundle: Uint8Array | undefined;
  /** How many commits on other branches aren't in it. */
  elsewhere: number;
  /** The first files with changes that aren't committed, and so aren't in it. Empty when there are none. */
  uncommitted: string;
};

const PACKED = /^([0-9a-f]{40,64}) (\S+) (\d+) (\d+)(?: (.*))?$/;
const TOO_LARGE = 'too large';

const within = (signal: AbortSignal | undefined) =>
  AbortSignal.any([timeoutSignal(PACK_MS), ...(signal ? [signal] : [])]);

type Given = Pick<StoredRepo, 'path'> & { start: NonNullable<StoredRepo['start']> };

/**
 * Packs the newest commit of a subagent's clone, or of the branch it began on when that one has nothing new.
 * Only what came since it began counts as new, but the bundle has everything that GitHub's default branch doesn't: the
 * other side may have lost the commit it began at, and another branch may be deleted at GitHub at any time. When that is
 * too large, only what is new goes along. Throws without a clone or a commit.
 */
async function pack(sandbox: Sandbox, { path, start }: Given, signal: AbortSignal): Promise<Packed> {
  const root = await sandbox.root();
  const file = platformPath(root, `packed-${crypto.randomUUID()}.bundle`);
  const refs = ['HEAD', `refs/heads/${start.branch}`];
  const old = `--glob=${quote(COPIED)}`;

  const script = [
    `cd -- ${quote(posix.join(root, path))} 2>/dev/null || exit 0`,
    // The agent may be using Git right now, which a lock of ours would stop.
    'export GIT_OPTIONAL_LOCKS=0',
    'set -- $(git rev-parse -q --verify origin/HEAD)',
    `began=$(git rev-parse -q --verify ${quote(`${start.commit}^{commit}`)})`,
    `for name in ${refs.map(quote).join(' ')}; do`,
    '  found=$(git rev-parse -q --verify "$name^{commit}") || continue',
    `  count=$(git rev-list --count "$found" --not "$@" $began ${old}) || exit 1`,
    '  commit=$found ref=$name',
    '  [ "$count" = 0 ] || break',
    'done',
    '[ -n "$commit" ] || exit 0',
    // One that takes long is as good as too large, and must leave time for the smaller one.
    `fits() { timeout ${BUNDLE_SECONDS} git bundle create -q ${quote(file)} "$ref" --not "$@" || { [ $? = 124 ] || exit 1; return 1; }; [ "$(stat -c %s ${quote(file)})" -le ${MAX_TRANSFER_BYTES} ]; }`,
    'if [ "$count" -gt 0 ]; then',
    `  mkdir -p ${quote(posix.dirname(file))} || exit 1`,
    `  fits "$@" || { [ -n "$began" ] && fits "$@" "$began"; } || { rm -f ${quote(file)}; echo ${quote(TOO_LARGE)}; exit 0; }`,
    'fi',
    `elsewhere=$(git rev-list --count --branches --not "$commit" "$@" $began ${old}) || exit 1`,
    `echo "$commit $ref $count $elsewhere $(git status --porcelain --no-renames | cut -c4- | ${FIRST_PATHS})"`,
  ];

  // Stopping the run ends only the wait.
  const { exitCode, stdout } = await untilAborted(sandbox.exec(script.join('\n'), PACK_MS), signal);

  if (exitCode !== 0) throw new Error(`The commits in ${path} could not be packed`);
  // A login shell's profile may have printed something first.
  const answer = stdout.trim().split('\n').at(-1) ?? '';

  if (answer === TOO_LARGE)
    throw new Error(
      `The new commits in ${path} take more than ${MAX_TRANSFER_BYTES / 1_048_576} MiB, or too long to pack.`,
    );

  const [, commit, ref, count, elsewhere, uncommitted = ''] = PACKED.exec(answer) ?? [];

  if (!commit || !ref || !refs.includes(ref)) throw new Error(`It has no clone at ~/${path} with a commit.`);
  const packed = { commit, ref, bundle: undefined, elsewhere: Number(elsewhere), uncommitted };

  if (count === '0') return packed;

  try {
    return { ...packed, bundle: await sandbox.readBytes(file, within(signal), MAX_TRANSFER_BYTES) };
  } finally {
    await sandbox.exec(`rm -f ${quote(file)}`, 5_000).catch(() => undefined);
  }
}

/** Lists uncommitted changes in an already-open sandbox clone without touching its index. */
export async function leftOutFrom(
  sandbox: Sandbox,
  path: string,
  stopped: AbortSignal,
  chatId: string,
): Promise<string | undefined> {
  const signal = within(stopped);

  try {
    const script = [
      'set -eo pipefail',
      // What a login shell's profile printed ends here.
      'echo',
      `cd -- ${quote(posix.join(await sandbox.root(), path))}`,
      'export GIT_OPTIONAL_LOCKS=0 LC_ALL=C',
      // What a copy loses (`atLastCommit`). Unlike `git diff`, `git status` keeps to the setting above.
      `{ git status --porcelain --no-renames -uno --ignore-submodules=all | cut -c4-; git clean -nd | sed -n 's/^Would remove //p'; } |`,
      `  ${FIRST_PATHS}`,
    ];

    const { exitCode, stdout } = await untilAborted(sandbox.exec(script.join('\n'), PACK_MS), signal);

    if (exitCode !== 0) throw new Error('Git could not list them');
    const paths = stdout.split('\n').at(-1);

    return paths ? `It began at your last commit, so these changes of yours aren't there: ${paths}.` : undefined;
  } catch (error) {
    stopped.throwIfAborted();
    logFault('Uncommitted changes not listed', error, { chat: chatId });

    return "It began at your last commit. Whether you have changes that aren't committed, and so aren't there, could not be checked.";
  }
}

/**
 * What a subagent that begins at this chat's last commit doesn't have, in words for the agent. Undefined when that is
 * nothing. It only looks: the agent may be using Git right now, so not even the index changes.
 */
export async function leftOut(host: ToolHost, stopped: AbortSignal): Promise<string | undefined> {
  const { baseUrl, repos } = host.store.repos();
  const path = repos.find(({ url }) => url === baseUrl)?.path ?? '';
  // The subagent is made, and its parent waits: after a restart the sandbox may have to be woken, or be out of reach.
  const signal = within(stopped);

  try {
    return await leftOutFrom(await toolWorkspace(host, signal), path, stopped, host.store.id);
  } catch (error) {
    stopped.throwIfAborted();
    logFault('Uncommitted changes not listed', error, { chat: host.store.id });

    return "It began at your last commit. Whether you have changes that aren't committed, and so aren't there, could not be checked.";
  }
}

/**
 * Puts the clone at `path` in a copy of its parent's sandbox on the subagent's own branch, whatever Git was in the middle
 * of there, at the last commit. Ignored files and the other clones stay as they are, and the parent's variables go: they
 * may hold a GitHub token that can push. Returns that commit.
 */
export async function startInCopy(
  sandbox: Sandbox,
  { path, others, branch }: { path: string; others: string[]; branch: string },
): Promise<string> {
  const home = await sandbox.root();

  const envFile = await envFilePath(sandbox);

  const script = [
    'set -euo pipefail',
    IN_COPY,
    `rm -f ${quote(envFile)} ${quote(`${envFile}.next`)}`,
    // Of the Git commands that ran in the original. In a linked worktree the branches are in the folder of the main one.
    `for repository in ${[path, ...others].map((one) => quote(posix.join(home, one))).join(' ')}; do`,
    '  git_dir=$(git -C "$repository" rev-parse --absolute-git-dir 2>/dev/null) || continue',
    '  common=$(git -C "$repository" rev-parse --path-format=absolute --git-common-dir)',
    '  find "$git_dir" "$common" -name "*.lock" -type f -delete',
    'done',
    `cd -- ${quote(posix.join(home, path))}`,
    'git_dir=$(git rev-parse --absolute-git-dir)',
    // Quitting ends only what Git would go on with. A reset of the index ends the rest, a merge among them.
    '{ [ ! -d "$git_dir/rebase-merge" ] && [ ! -d "$git_dir/rebase-apply" ]; } || git rebase --quit || git am --quit',
    'git cherry-pick --quit',
    'git revert --quit',
    'git reset -q',
    '[ ! -e "$git_dir/BISECT_START" ] || git bisect reset HEAD >/dev/null',
    `git fetch -q . ${quote(`+refs/heads/*:${COPIED}/*`)}`,
    `git checkout -q --no-track -B ${quote(branch)}`,
    ...atLastCommit(branch),
    'git rev-parse HEAD',
  ];

  const { exitCode, stdout } = await sandbox.exec(script.join('\n'), START_MS);

  if (exitCode !== 0) throw new Error(`The copy of ${path} could not be put on the branch ${branch}`);

  // A login shell's profile may have printed something first.
  return stdout.trim().split('\n').at(-1) ?? '';
}

async function upload(sandbox: Sandbox, name: string, bundle: Uint8Array, signal?: AbortSignal): Promise<string> {
  const file = platformPath(await sandbox.root(), name);

  try {
    await sandbox.write(file, bundle, within(signal), MAX_TRANSFER_BYTES);
  } catch (error) {
    if (!(error instanceof FileError && error.code === 'not_found')) throw error;
    await sandbox.mkdir(posix.dirname(file), within(signal));
    await sandbox.write(file, bundle, within(signal), MAX_TRANSFER_BYTES);
  }

  return file;
}

const workspaceOf = ({ store }: ToolHost, id: string) => new SessionStore(store.db, id).requireSession().workspace.id;

/** Whether a subagent has a run, which the person may have started, or waits for something that starts one. */
function isAtWork({ store: { db } }: ToolHost, id: string): boolean {
  const store = new SessionStore(db, id);
  const inputs = new Inputs(db, id, new Transcript(db, id, () => []));

  return inputs.running(store.requireSession().conversationId).length > 0 || waitsFor(db, id) !== undefined;
}

/** Packs what a subagent committed since it began, in its own sandbox, which is woken for it. */
async function packSubagent(host: ToolHost, id: string, given: Given, signal: AbortSignal) {
  const packed = await untilAborted(
    host.workspaces.whileActive(id, workspaceOf(host, id), (sandbox) => pack(sandbox, given, signal), false),
    signal,
  );

  if (packed.ok) return packed.value;
  if (packed.refused === 'expired') throw new CommitsGone(`Its sandbox was deleted, and they are gone with it.`);

  throw new Error(
    {
      no_memory: renderMessage('sandbox_no_memory'),
      no_machine: renderMessage('sandbox_no_machine'),
      no_starts: renderMessage('sandbox_no_starts'),
      too_many: renderMessage('sandbox_too_many'),
      refused: 'The sandbox service refused to wake its sandbox.',
      unavailable: 'Its sandbox could not be woken.',
      not_ready: 'Its sandbox is not ready yet.',
    }[packed.refused],
  );
}

/** The repository a subagent was given, and where the chat's own clone of it is. */
function sharedRepo({ store }: ToolHost, id: string): { given: Given; path: string } {
  const theirs = new SessionStore(store.db, id).repos().repos.find(({ start }) => start !== undefined);

  if (!theirs?.start) throw new Error(`Subagent ${id} was not given a repository`);
  const ours = store.repos().repos.find(({ url }) => url === theirs.url);

  if (!ours) throw new Error(`You have no clone of ${theirs.url}`);

  return { given: { path: theirs.path, start: theirs.start }, path: ours.path };
}

/** What isn't in the commits that came, in words for the agent. */
const notPacked = ({ elsewhere, uncommitted }: Packed) =>
  [
    ...(elsewhere > 0 ? [`It has commits on other branches that aren't in it: ${elsewhere}.`] : []),
    ...(uncommitted ? [`It has changes that it did not commit:\n${quoted(uncommitted)}`] : []),
  ]
    .map((line) => `\n${line}`)
    .join('');

/** Runs a script in the chat's own clone, and gives what it printed. Throws with that when it fails. */
async function inClone(sandbox: Sandbox, path: string, script: readonly string[], signal: AbortSignal) {
  const lines = ['exec 2>&1', `cd -- ${quote(path)} || exit 1`, ...script];
  const { exitCode, stdout } = await untilAborted(sandbox.exec(lines.join('\n'), PACK_MS), signal);
  const said = stdout.trim();

  if (exitCode !== 0) throw new Error(`Git in your clone ~/${path} said: ${said.slice(-FAILURE_CHARS)}`);

  return said;
}

/**
 * Where commits go in the chat's clone. `free` is a branch to load them into: the subagent's own, unless the agent has it
 * open somewhere or has committed on it, and then the next one with a number, so nothing of the agent's ever moves. `have`
 * is one that is at the newest commit already, as after a restart, and `merged` says that the agent has taken it.
 */
const PLACE = /^(?:(merged)|(have|free) (\S+))$/;

const findPlace = (branch: string, commit: string) => [
  `commit=${commit} name=${quote(branch)} number=1`,
  '! git merge-base --is-ancestor "$commit" HEAD 2>/dev/null || { echo merged; exit 0; }',
  "open=$(git worktree list --porcelain | sed -n 's|^branch refs/heads/||p')",
  'while tip=$(git rev-parse -q --verify "refs/heads/$name"); do',
  '  [ "$tip" != "$commit" ] || { echo "have $name"; exit 0; }',
  `  [ "$tip" != "$(git rev-parse -q --verify "${BROUGHT}/$name")" ] || grep -qxF -- "$name" <<< "$open" || break`,
  `  number=$((number + 1)); name=${quote(branch)}-$number`,
  'done',
  'echo "free $name"',
];

const listSummary = (name: string) => [
  `git log --oneline -${LISTED_COMMITS} ${quote(`HEAD..${name}`)}`,
  // Histories that share nothing have no such difference.
  `git diff --shortstat ${quote(`HEAD...${name}`)} 2>/dev/null || true`,
];

/** Loads a bundle into the chat's clone as a branch, deletes the bundle, and returns the commit summary. */
async function loadAndList(
  host: ToolHost,
  sandbox: Sandbox,
  target: { path: string; name: string; file: string; ref: string },
  signal: AbortSignal,
) {
  const { path, name, file, ref } = target;
  const into = [`refs/heads/${name}`, `${BROUGHT}/${name}`].map((to) => quote(`+${ref}:${to}`)).join(' ');
  // The agent may be using Git right now, and what it fetched last stays what it fetched last.
  const fetch = `git fetch -q --no-tags --no-write-fetch-head ${quote(file)} ${into}`;
  const after = [`rm -f ${quote(file)}`, ...listSummary(name)];

  try {
    return await inClone(sandbox, path, [`${fetch} || exit 1`, ...after], signal);
  } catch {
    signal.throwIfAborted();
    // The subagent may build on commits that GitHub has and this clone hasn't seen.
    await syncSandbox(host, sandbox);
    const origin = 'GIT_TERMINAL_PROMPT=0 timeout 30 git fetch -q --no-write-fetch-head origin';

    return inClone(sandbox, path, [`${origin} || exit 1`, `${fetch} || exit 1`, ...after], signal);
  }
}

/** Puts what a subagent committed into the chat's own clone, and says where it is. */
async function unpack(
  host: ToolHost,
  id: string,
  packed: Packed & { bundle: Uint8Array },
  branch: string,
  path: string,
  signal: AbortSignal,
) {
  const sandbox = await toolWorkspace(host, signal);
  // A login shell's profile may have printed something first.
  const answer = (await inClone(sandbox, path, findPlace(branch, packed.commit), signal)).split('\n').at(-1) ?? '';
  const [, merged, found, name] = PLACE.exec(answer) ?? [];

  if (merged) return `Your checkout ~/${path} has all that it committed.`;
  if (!name) throw new Error(`Your clone ~/${path} could not be looked at`);

  let listed: string;

  if (found === 'free') {
    // One name for each subagent, so a server that dies here leaves no second file.
    const file = await upload(sandbox, `brought-${id}.bundle`, packed.bundle, signal);

    try {
      listed = await loadAndList(host, sandbox, { path, name, file, ref: packed.ref }, signal);
    } catch (error) {
      await sandbox.exec(`rm -f ${quote(file)}`, 5_000).catch(() => undefined);
      throw error;
    }
  } else {
    listed = await inClone(sandbox, path, listSummary(name), signal);
  }

  const why =
    name === branch ? '' : ` \`${branch}\` is open in a worktree or has commits of yours, so it is as it was.`;

  return `What it committed is on the branch \`${name}\` in your clone ~/${path}.${why} Nothing was merged: \`git merge ${name}\` there takes it, and \`git worktree add\` opens it beside your files.\n${quoted(listed)}`;
}

/** The subagent's commits are gone for good, so asking for them again is no use. */
class CommitsGone extends Error {}

type Bringing = {
  /** Whether anybody still wants them: a stop takes back the report that waits for them. */
  isWanted: () => boolean;
  /** Aborted when the server stops. The next one begins again, which brings nothing twice. */
  stopped: AbortSignal;
};

/**
 * Brings what a subagent with a sandbox of its own committed into the clone of the chat that made it, and says what came,
 * for the end of its report. When that fails it says why, and how to try again. Only a stop of the server makes it throw.
 */
export async function bringCommits(host: ToolHost, id: string, { isWanted, stopped }: Bringing): Promise<string> {
  const late = timeoutSignal(HANDOVER_MS);
  const signal = AbortSignal.any([stopped, late]);

  try {
    const { given, path } = sharedRepo(host, id);
    // First, while its sandbox is still awake. Without commits, the one of the chat isn't woken.
    const packed = await packSubagent(host, id, given, signal);
    const { bundle } = packed;
    if (!isWanted()) return '';

    const came = bundle
      ? await unpack(host, id, { ...packed, bundle }, given.start.branch, path, signal)
      : 'It committed nothing new.';

    // Its work is handed over, so its sandbox can give its memory back. A message wakes it.
    if (!thread(host.store.db, id)?.owesReport && !isAtWork(host, id))
      void host.workspaces.sleep(id, workspaceOf(host, id));

    return `\n\n${came}${notPacked(packed)}`;
  } catch (error) {
    stopped.throwIfAborted();
    logFault('Commits not handed over', error, { chat: host.store.id, subagent: id });
    const said = error instanceof Error ? error.message : String(error);
    const why = late.aborted ? `It took longer than ${HANDOVER_MS / 60_000} minutes.` : said;
    const again = `They are still in its sandbox, and its next report tries again. A message gets you one: ${through('thread_send', { session: id, message: 'Report again' })}.`;

    return `\n\nIts commits did not come to your clone. ${why}${error instanceof CommitsGone ? '' : `\n${again}`}`;
  }
}
