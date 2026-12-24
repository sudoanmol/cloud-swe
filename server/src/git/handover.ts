import { posix } from 'node:path';

import { SessionId } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import { ownSubagent } from '../harness/orchestrator.ts';
import { SessionStore, type StoredRepo, WORKER } from '../harness/session-store.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { untilAborted } from '../lib/concurrency.ts';
import { renderMessage } from '../lib/errors.ts';
import { quote } from '../lib/text.ts';
import { text } from '../lib/tool-result.ts';
import { platformPath, type Sandbox } from '../sandboxes/index.ts';
import { MAX_TRANSFER_BYTES } from '../sandboxes/provider.ts';

// Commits go between an agent's sandbox and its subagent's as a Git bundle: a file with the commits that
// GitHub's default branch doesn't have. Neither sandbox reaches the other, and a subagent can't push.

const PACK_MS = 60_000;
const LISTED_COMMITS = 20;

// Where a copy of a sandbox keeps the branches it came with, so that they don't count as the subagent's work.
const COPIED = 'refs/cloud-swe/copied';

/** The newest work in a clone, and what GitHub's default branch doesn't have of it. */
type Packed = {
  commit: string;
  /** The name the bundle has the commit under. */
  ref: string;
  /** Undefined when there is nothing new. */
  bundle: Uint8Array | undefined;
  /** How many commits on other branches aren't in it. */
  elsewhere: number;
  /** Whether there are changes that aren't committed, and so aren't in it. */
  isPartial: boolean;
};

const PACKED = /^([0-9a-f]{40,64}) (\S+) (\d+) (\d+) (\d+)$/;
const TOO_LARGE = 'too large';

const within = (signal: AbortSignal | undefined) =>
  AbortSignal.any([AbortSignal.timeout(PACK_MS), ...(signal ? [signal] : [])]);

/**
 * Packs the newest commit of the clone at `path`, or of its branch `own` when that one has nothing new. It leaves out what
 * the other side is sure to have: `known`, and GitHub's default branch. Another branch may be deleted there at any time.
 * Undefined without a clone or a commit.
 */
async function pack(
  sandbox: Sandbox,
  { path, known, own, signal }: { path: string; known?: string; own?: string; signal: AbortSignal },
): Promise<Packed | undefined> {
  const root = await sandbox.root();
  const file = platformPath(root, `packed-${crypto.randomUUID()}.bundle`);
  const refs = ['HEAD', ...(own ? [`refs/heads/${own}`] : [])];

  const script = [
    `cd -- ${quote(posix.join(root, path))} 2>/dev/null || exit 0`,
    // The agent may be using Git right now, which a lock of ours would stop.
    'export GIT_OPTIONAL_LOCKS=0',
    'set -- $(git rev-parse -q --verify origin/HEAD)',
    ...(known ? [`git cat-file -e ${quote(known)} 2>/dev/null && set -- "$@" ${quote(known)}`] : []),
    `for name in ${refs.map(quote).join(' ')}; do`,
    '  found=$(git rev-parse -q --verify "$name^{commit}") || continue',
    `  count=$(git rev-list --count "$found" --not "$@" --glob=${quote(COPIED)}) || exit 1`,
    '  commit=$found ref=$name',
    '  [ "$count" = 0 ] || break',
    'done',
    '[ -n "$commit" ] || exit 0',
    'if [ "$count" -gt 0 ]; then',
    `  mkdir -p ${quote(posix.dirname(file))} && git bundle create -q ${quote(file)} "$ref" --not "$@" || exit 1`,
    `  [ "$(stat -c %s ${quote(file)})" -le ${MAX_TRANSFER_BYTES} ] || { rm ${quote(file)}; echo ${quote(TOO_LARGE)}; exit 0; }`,
    'fi',
    `elsewhere=$(git rev-list --count --branches --not "$commit" "$@" --glob=${quote(COPIED)}) || exit 1`,
    'echo "$commit $ref $count $elsewhere $(git status --porcelain | wc -l)"',
  ];

  // Stopping the run ends only the wait.
  const { exitCode, stdout } = await untilAborted(sandbox.exec(script.join('\n'), PACK_MS), signal);

  if (exitCode !== 0) throw new Error(`The commits in ${path} could not be packed`);
  // A login shell's profile may have printed something first.
  const answer = stdout.trim().split('\n').at(-1) ?? '';

  if (answer === TOO_LARGE)
    throw new Error(
      `The commits in ${path} that GitHub's default branch doesn't have take more than ${MAX_TRANSFER_BYTES / 1_048_576} MiB, too much to hand over`,
    );

  const [, commit, ref, count, elsewhere, changed] = PACKED.exec(answer) ?? [];

  if (!commit || !ref) return undefined;
  const packed = { commit, ref, bundle: undefined, elsewhere: Number(elsewhere), isPartial: changed !== '0' };

  if (count === '0') return packed;

  try {
    return { ...packed, bundle: await sandbox.readBytes(file, within(signal), MAX_TRANSFER_BYTES) };
  } finally {
    await sandbox.exec(`rm -f ${quote(file)}`, 5_000).catch(() => undefined);
  }
}

/** What a subagent begins with: a commit of the clone at `path`, and whether its parent has changes that aren't in it. */
export type Base = Pick<Packed, 'commit' | 'bundle' | 'isPartial'> & { path: string };

/** What a subagent of this chat starts from: the last commit in its base repository. Undefined without a clone of it. */
export async function packBase(host: ToolHost, signal: AbortSignal): Promise<Base | undefined> {
  const { baseUrl, repos } = host.store.repos();
  const base = repos.find(({ url }) => url === baseUrl);

  if (!base) return undefined;
  const sandbox = await toolWorkspace(host, signal);
  await syncSandbox(host, sandbox);

  const packed = await pack(sandbox, { path: base.path, signal });

  return packed && { ...packed, path: base.path };
}

/** Puts the clone in a copy of its parent's sandbox on the subagent's own branch, at the commit it starts from. */
export async function startInCopy(sandbox: Sandbox, { path, commit }: Base, branch: string) {
  const script = [
    `cd -- ${quote(posix.join(await sandbox.root(), path))} || exit 1`,
    `git fetch -q . ${quote(`+refs/heads/*:${COPIED}/*`)} || exit 1`,
    `git checkout -q --no-track -B ${quote(branch)} ${quote(commit)}`,
  ];

  const { exitCode } = await sandbox.exec(script.join('\n'), PACK_MS);

  if (exitCode !== 0) throw new Error(`The copy of ${path} could not be put on the branch ${branch}`);
}

/** Keeps the commits a subagent starts from for as long as it lives: a sandbox that replaces its first needs them too. */
export const saveBundle = (db: StateDb, id: string, bundle: Uint8Array) =>
  db.sql.query('INSERT INTO handed_over (session_id, bundle) VALUES (?, ?)').run(id, bundle);

/** Puts the commits a chat was given into its sandbox, and says where. Undefined when it was given none. */
export async function placeBundle({ db, id }: SessionStore, sandbox: Sandbox): Promise<string | undefined> {
  const bundle = db.sql
    .query<{ bundle: Uint8Array }, [string]>('SELECT bundle FROM handed_over WHERE session_id = ?')
    .get(id)?.bundle;

  if (!bundle) return undefined;

  return upload(sandbox, 'handed-over.bundle', bundle);
}

async function upload(sandbox: Sandbox, name: string, bundle: Uint8Array, signal?: AbortSignal): Promise<string> {
  const file = platformPath(await sandbox.root(), name);
  await sandbox.mkdir(posix.dirname(file), within(signal));
  await sandbox.write(file, bundle, within(signal), MAX_TRANSFER_BYTES);

  return file;
}

/** Packs what a subagent committed since it began, in its own sandbox, which is woken for it. */
async function packSubagent(host: ToolHost, id: string, { path, start }: StoredRepo, signal: AbortSignal) {
  const { workspace } = new SessionStore(host.store.db, id).requireSession();

  const packed = await host.workspaces.whileActive(id, workspace.id, (sandbox) =>
    pack(sandbox, { path, known: start?.commit, own: start?.branch, signal }),
  );

  if (packed.ok) return packed.value;

  throw new Error(
    {
      expired: `The sandbox of subagent ${id} was deleted, and its commits with it`,
      limit: renderMessage('sandbox_limit_reached', { limit: host.env.MAX_SANDBOXES }),
      no_room: renderMessage('sandbox_no_room'),
      unavailable: `The sandbox of subagent ${id} could not be woken; try again`,
    }[packed.refused],
  );
}

/** The repository a subagent was given, and where the chat's own clone of it is. */
function sharedRepo({ store }: ToolHost, id: string) {
  const theirs = new SessionStore(store.db, id).repos().repos.find(({ start }) => start !== undefined);

  if (!theirs?.start) throw new Error(`Subagent ${id} was not given a repository`);
  const ours = store.repos().repos.find(({ url }) => url === theirs.url);

  if (!ours) throw new Error(`You have no clone of ${theirs.url}`);

  return { theirs, path: ours.path, branch: theirs.start.branch };
}

/** What isn't in the commits that came. */
const leftOut = ({ elsewhere, isPartial }: Packed) =>
  [
    ...(elsewhere > 0 ? [`It has commits on other branches that aren't in it: ${elsewhere}.`] : []),
    ...(isPartial ? ['It also has changes that it did not commit.'] : []),
  ].join(' ');

export const pullTool = (host: ToolHost) =>
  defineTool({
    name: 'pull_subagent_commits',
    description:
      "Get what a subagent of yours with a sandbox of its own committed in your base repository into your own clone, as a branch `subagent/<name>`. It merges nothing: look at the branch, then merge or push what you want. Call it again for the subagent's later commits. The branch then moves to its newest one, so don't commit on it yourself.",
    parameters: z.object({ session: SessionId }),
    replay: 'safe',
    async execute({ session }, { signal }) {
      const { id, role } = ownSubagent(host, session);

      if (role !== WORKER) return text(`Subagent ${id} works in your sandbox, so its commits are there already.`);
      const { theirs, path, branch } = sharedRepo(host, id);
      // First, so that the subagent's sandbox isn't woken for a chat whose own can't be.
      const sandbox = await toolWorkspace(host, signal);
      await syncSandbox(host, sandbox);
      const packed = await packSubagent(host, id, theirs, signal);

      if (!packed) return text(`Subagent ${id} has no clone at ${theirs.path}, so there is nothing to get.`, true);

      if (!packed.bundle)
        return text(`Subagent ${id} has committed nothing new in ${theirs.path}. ${leftOut(packed)}`.trim());
      const file = await upload(sandbox, `${crypto.randomUUID()}.bundle`, packed.bundle, signal);

      const script = [
        `trap 'rm -f ${quote(file)}' EXIT`,
        'exec 2>&1',
        `cd -- ${quote(path)} || exit 1`,
        `load() { git fetch -q --no-tags ${quote(file)} ${quote(`+${packed.ref}:refs/heads/${branch}`)}; }`,
        // The subagent may build on commits that GitHub has and this clone hasn't seen.
        'load 2>/dev/null || { GIT_TERMINAL_PROMPT=0 timeout 30 git fetch -q origin; load; } || exit 1',
        `git log --oneline -${LISTED_COMMITS} ${quote(`HEAD..${branch}`)}`,
        // Histories that share nothing have no such difference.
        `git diff --shortstat ${quote(`HEAD...${branch}`)} 2>/dev/null || true`,
      ].join('\n');

      const { exitCode, stdout } = await untilAborted(sandbox.exec(script, PACK_MS), signal);

      if (exitCode !== 0) return text(`The commits could not be loaded into ${path}:\n${stdout}`, true);
      const loaded = `The commits of subagent ${id} are on the branch ${branch} in ${path}. ${leftOut(packed)}`.trim();

      return text(`${loaded}\n\n${stdout}`.trim());
    },
  });
