import { posix } from 'node:path';

import { SessionId } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { StateDb } from '../db/state.ts';
import { syncSandbox } from '../environments/sync.ts';
import { ownSubagent } from '../harness/orchestrator.ts';
import { SessionStore } from '../harness/session-store.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { quote } from '../lib/text.ts';
import { text } from '../lib/tool-result.ts';
import { platformPath, type Sandbox } from '../sandboxes/index.ts';
import { MAX_TRANSFER_BYTES } from '../sandboxes/provider.ts';

// Commits go between an agent's sandbox and its subagent's as a Git bundle: a file with the commits that GitHub doesn't
// have. Neither sandbox reaches the other, and a subagent can't push.

const PACK_MS = 60_000;
const LISTED_COMMITS = 20;

/** The last commit of a repository, and what GitHub doesn't have of it. */
export type Packed = {
  commit: string;
  /** Undefined when GitHub has it all. */
  bundle: Uint8Array | undefined;
  /** Whether there are changes that aren't committed, and so aren't in it. */
  isPartial: boolean;
};

const within = (signal: AbortSignal | undefined) =>
  AbortSignal.any([AbortSignal.timeout(PACK_MS), ...(signal ? [signal] : [])]);

/** Packs the last commit of a repository, but for what `known` holds, a commit the other side has. Undefined without one. */
async function pack(
  sandbox: Sandbox,
  { path, known, signal }: { path: string; known?: string; signal?: AbortSignal },
): Promise<Packed | undefined> {
  const root = await sandbox.root();
  const file = platformPath(root, `packed-${crypto.randomUUID()}.bundle`);

  const { exitCode, stdout } = await sandbox.exec(
    [
      `cd -- ${quote(posix.join(root, path))} 2>/dev/null && commit=$(git rev-parse -q --verify HEAD) || exit 0`,
      // A branch that was deleted on GitHub, as after a merge, still looks as if GitHub had its commits.
      'GIT_TERMINAL_PROMPT=0 timeout 30 git fetch -q --prune origin 2>/dev/null',
      'set -- HEAD --not --remotes=origin',
      ...(known ? [`git cat-file -e ${quote(known)} 2>/dev/null && set -- "$@" ${quote(known)}`] : []),
      'count=$(git rev-list --count "$@") || exit 1',
      'if [ "$count" -gt 0 ]; then',
      `  mkdir -p ${quote(posix.dirname(file))} && git bundle create -q ${quote(file)} "$@" || exit 1`,
      'fi',
      'echo "$commit $count $(git status --porcelain | wc -l)"',
    ].join('\n'),
    PACK_MS,
  );

  if (exitCode !== 0) throw new Error(`The commits in ${path} could not be packed`);
  const [commit, count, changed] = stdout.trim().split(' ');

  if (!commit) return undefined;
  const packed = { commit, bundle: undefined, isPartial: changed !== '0' };

  if (count === '0') return packed;

  try {
    return { ...packed, bundle: await sandbox.readBytes(file, within(signal), MAX_TRANSFER_BYTES) };
  } finally {
    await sandbox.exec(`rm -f ${quote(file)}`, 5_000).catch(() => undefined);
  }
}

/** What a subagent of this chat starts from: the last commit in its base repository. Undefined without a clone of it. */
export async function packBase(host: ToolHost, signal: AbortSignal): Promise<Packed | undefined> {
  const { baseUrl, repos } = host.store.repos();
  const base = repos.find(({ url }) => url === baseUrl);

  if (!base) return undefined;
  const sandbox = await toolWorkspace(host, signal);
  await syncSandbox(host, sandbox);

  return pack(sandbox, { path: base.path, signal });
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
async function packSubagent(host: ToolHost, id: string, signal: AbortSignal) {
  const store = new SessionStore(host.store.db, id);
  const repo = store.repos().repos.find(({ start }) => start !== undefined);

  if (!repo?.start) throw new Error(`Subagent ${id} was not given a repository`);
  const { start, path, url } = repo;

  const packed = await host.workspaces.whileActive(id, store.requireSession().workspace.id, (sandbox) =>
    pack(sandbox, { path, known: start.commit, signal }),
  );

  if (packed.ok) return { ...packed.value, url, branch: start.branch };

  throw new Error(
    packed.refused === 'expired'
      ? `The sandbox of subagent ${id} was deleted, and its commits with it`
      : `The sandbox of subagent ${id} could not be woken; try again`,
  );
}

export const pullTool = (host: ToolHost) =>
  defineTool({
    name: 'pull_subagent_commits',
    description:
      "Get what a subagent of yours committed into your own clone, as a branch `subagent/<name>`. It merges nothing: look at the branch, then merge or push what you want. Call it again for the subagent's later commits. The branch then moves to its newest one, so don't commit on it yourself.",
    parameters: z.object({ session: SessionId }),
    replay: 'safe',
    async execute({ session }, { signal }) {
      const { id } = ownSubagent(host, session);
      const { bundle, branch, url, isPartial } = await packSubagent(host, id, signal);
      const left = isPartial ? ' It also has changes that it did not commit.' : '';

      if (!bundle) return text(`Subagent ${id} has committed nothing.${left}`);
      const path = host.store.repos().repos.find((repo) => repo.url === url)?.path;

      if (path === undefined) throw new Error(`You have no clone of ${url}`);
      const sandbox = await toolWorkspace(host, signal);
      const file = await upload(sandbox, `${crypto.randomUUID()}.bundle`, bundle, signal);

      const { exitCode, stdout } = await sandbox.exec(
        [
          `trap 'rm -f ${quote(file)}' EXIT`,
          'exec 2>&1',
          `cd -- ${quote(path)} || exit 1`,
          `load() { git fetch -q --no-tags ${quote(file)} ${quote(`+HEAD:refs/heads/${branch}`)}; }`,
          // The subagent may build on commits that GitHub has and this clone hasn't seen.
          'load 2>/dev/null || { GIT_TERMINAL_PROMPT=0 timeout 30 git fetch -q origin; load; } || exit 1',
          `git log --oneline -${LISTED_COMMITS} ${quote(`HEAD..${branch}`)}`,
          `git diff --shortstat ${quote(`HEAD...${branch}`)}`,
        ].join('\n'),
        PACK_MS,
      );

      if (exitCode !== 0) return text(`The commits could not be loaded into ${path}:\n${stdout}`, true);

      return text(`The commits of subagent ${id} are on the branch ${branch} in ${path}.${left}\n\n${stdout}`.trim());
    },
  });
