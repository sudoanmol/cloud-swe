import { Buffer } from 'node:buffer';
import { posix } from 'node:path';

import type { RepoGuidance, SessionStore } from '../harness/session-store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { waitAtMost } from '../lib/concurrency.ts';
import { quote } from '../lib/text.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import { parseSkill, SKILL_NAME } from './skill-file.ts';

/** The most the model gets of one `AGENTS.md`. */
const INSTRUCTIONS_BYTES = 32 * 1024;

// Enough for the head of a `SKILL.md`, which has its name and when to use it.
const SKILL_HEAD_BYTES = 8 * 1024;
const SKILLS = '.agents/skills';

// Of one repository: with this many, the names alone still fit the list.
const MOST_SKILLS = 100;

// The deeper folders with an `AGENTS.md` that are looked for in a command.
const MOST_FOLDERS = 200;

// A clone gets this many times 50 seconds: one command must not stay open for long.
const CLONE_LOOKS = 12;

// What is known already is used when a sandbox takes longer.
const AGAIN_MS = 5_000;

/** Files to read in a repository: a pattern as the shell takes it, how much of each file, and how many at most. */
type Wanted = { pattern: string; bytes: number; most?: number };

/**
 * Reads files of a repository in one command, by their path in it. One that isn't there is left out, and so is one that
 * a link takes out of the repository. A byte more than asked for shows that a file is longer.
 */
async function readFiles(sandbox: Sandbox, repo: string, wanted: Wanted[]): Promise<Map<string, string>> {
  const script = [
    `cd -- ${quote(posix.join(await sandbox.root(), repo))} || exit 1`,
    'top=$(pwd -P)',
    ...wanted.map(
      ({ pattern, bytes, most = 100 }) => `left=${most}
for file in ${pattern}; do
  real=$(realpath -e -- "$file" 2>/dev/null) && [ -f "$real" ] || continue
  [ $((left--)) -gt 0 ] || break
  case $real in "$top"/*) printf '%s\\0%s\\0' "$file" "$(head -c ${bytes + 1} -- "$real" | base64 -w 0)" ;; esac
done`,
    ),
  ];

  const { exitCode, stdout } = await sandbox.exec(script.join('\n'), 5_000);

  if (exitCode !== 0) throw new Error('The repository could not be read');
  const fields = stdout.split('\0');

  return new Map(
    Array.from({ length: Math.floor(fields.length / 2) }, (_, index) => {
      const [file = '', content = ''] = fields.slice(index * 2);

      return [file, new TextDecoder().decode(Buffer.from(content, 'base64'))] as const;
    }),
  );
}

/** A text of at most `limit` bytes, and a line that says so when that isn't all of it. */
export function cutTo(text: string, limit: number): string {
  const bytes = Buffer.from(text);

  return bytes.length > limit
    ? `${bytes.subarray(0, limit).toString()}\n[Cut at ${limit / 1024} KB. Read the file itself for the rest.]`
    : text;
}

/** The `AGENTS.md` files among `folders`, which are paths in the repository, by their path in it. */
export async function readInstructions(sandbox: Sandbox, repo: string, folders: string[]) {
  const pattern = folders.map((folder) => quote(posix.join(folder, 'AGENTS.md'))).join(' ');
  const found = await readFiles(sandbox, repo, [{ pattern, bytes: INSTRUCTIONS_BYTES }]);

  return found
    .entries()
    .filter(([, text]) => text.trim() !== '')
    .map(([file, text]) => ({ file, text: cutTo(text, INSTRUCTIONS_BYTES) }))
    .toArray();
}

/** Where a repository keeps a skill, from the sandbox's working folder. */
export const repoSkillFolder = (repo: string, name: string) => posix.join(repo, SKILLS, name);

/** The text of a repository's skill as it is now. */
export async function readRepoSkill(sandbox: Sandbox, repo: string, name: string, bytes: number) {
  const file = posix.join(SKILLS, name, 'SKILL.md');

  return (await readFiles(sandbox, repo, [{ pattern: quote(file), bytes }])).get(file);
}

/** The folders below a repository's top that have an `AGENTS.md`, by their path in it. */
async function foldersWithInstructions(sandbox: Sandbox, repo: string): Promise<string[]> {
  const folder = quote(posix.join(await sandbox.root(), repo));
  const { exitCode, stdout } = await sandbox.exec(`git -C ${folder} ls-files -z -- ':(glob)*/**/AGENTS.md'`, 5_000);

  if (exitCode !== 0) throw new Error('The folders with an AGENTS.md could not be listed');

  return stdout
    .split('\0')
    .filter((file) => file !== '')
    .slice(0, MOST_FOLDERS)
    .map((file) => posix.dirname(file));
}

/** What a checkout tells the agent: its `AGENTS.md` files, and which skills it has. */
async function readGuidance(sandbox: Sandbox, repo: string): Promise<RepoGuidance> {
  const [files, folders] = await Promise.all([
    readFiles(sandbox, repo, [
      { pattern: 'AGENTS.md', bytes: INSTRUCTIONS_BYTES },
      { pattern: `${SKILLS}/*/SKILL.md`, bytes: SKILL_HEAD_BYTES, most: MOST_SKILLS },
    ]),
    foldersWithInstructions(sandbox, repo),
  ]);

  const instructions = files.get('AGENTS.md')?.trim() ? files.get('AGENTS.md') : undefined;

  return {
    ...(instructions !== undefined && { instructions: cutTo(instructions, INSTRUCTIONS_BYTES) }),
    folders,
    skills: files
      .entries()
      .map(([file, text]) => [posix.basename(posix.dirname(file)), text] as const)
      .filter(([name, text]) => SKILL_NAME.test(name) && text.startsWith('---'))
      .map(([name, text]) => parseSkill(name, text))
      .toArray(),
  };
}

/** Saves what a checkout tells the agent. */
export async function learnRepo(store: SessionStore, sandbox: Sandbox, repo: string): Promise<void> {
  store.saveGuidance(repo, await readGuidance(sandbox, repo));
}

/**
 * Learns again what the chat's checkouts tell the agent, which a pull, an edit or another branch may have changed. What
 * is known stands when the sandbox doesn't run, which this never wakes, or doesn't answer within a few seconds.
 */
export const learnAgain = ({ store, workspaces }: Pick<ToolHost, 'store' | 'workspaces'>): Promise<void> =>
  waitAtMost(AGAIN_MS, async () => {
    const place = store.place();
    const { sandbox } = place ? await workspaces.running(place.sessionId, place.workspaceId) : {};

    if (sandbox) await Promise.allSettled(store.checkouts().map(({ path }) => learnRepo(store, sandbox, path)));
  });

/** What the checkouts at `repos` tell the agent. One that can't be read within a few seconds is left out. */
export async function guidanceOf(sandbox: Sandbox, repos: readonly string[]): Promise<Record<string, RepoGuidance>> {
  const found: Record<string, RepoGuidance> = {};

  const read = async (repo: string) => {
    found[repo] = await readGuidance(sandbox, repo);
  };

  await waitAtMost(AGAIN_MS, () => Promise.allSettled(repos.map(read)));

  return { ...found };
}

/** Waits for the clone a new chat starts with, which no tool call waits for, and then learns from it. */
export async function learnFirstRepo(store: SessionStore, sandbox: Sandbox, repo: string, signal: AbortSignal) {
  try {
    const checkout = quote(posix.join(await sandbox.root(), repo, '.git'));
    const wait = `for _ in $(seq 200); do [ -d ${checkout} ] && exit 0; sleep 0.25; done; exit 1`;

    for (let looks = 0; looks < CLONE_LOOKS && !signal.aborted; looks++)
      if ((await sandbox.exec(wait, 60_000)).exitCode === 0) return await learnRepo(store, sandbox, repo);
  } catch {
    // The sandbox or the server stopped. The first file tool used in the repository learns it instead.
  }
}
