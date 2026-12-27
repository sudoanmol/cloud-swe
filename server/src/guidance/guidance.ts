import { posix } from 'node:path';

import { type Entry, type Instructions, isAssistant, isResult, type Notice, toolCalls } from '../harness/entries.ts';
import { isPersons } from '../harness/said.ts';
import type { Skill, Worktree } from '../harness/session-store.ts';
import { type ToolHost, toolWorkspace } from '../harness/tool-host.ts';
import type { Tool } from '../harness/tools.ts';
import { type Sandbox, sandboxPath, type Start } from '../sandboxes/index.ts';
import { OwnSkills } from './own-skills.ts';
import { learnRepo, readInstructions, readRepoSkill, repoSkillFolder } from './repo-files.ts';

// The nested `AGENTS.md` files one call may bring along.
const CALL_BYTES = 64 * 1024;

// The list of skills, all of it.
const LIST_BYTES = 12 * 1024;

/** The most the model gets of one `SKILL.md`. */
export const SKILL_BYTES = 64 * 1024;

const LIST_INTRO =
  'Skills are instructions for a kind of task. When a task fits one, load it with the `skill` tool before you start.';

type Host = Pick<ToolHost, 'env' | 'mcp' | 'store' | 'transcript' | 'workspaces' | 'woken'>;
export type FoundSkill = { name: string } & ({ text: string } | { repo: string });

const lineOf = ({ name, description }: Skill) => `- ${name}: ${description}`;
const sizeOf = (lines: readonly string[]) => Buffer.byteLength(lines.join('\n'));

/** The list within `room`: the longest descriptions are cut first, all to one length. */
function skillLines(skills: readonly Skill[], room: number): string[] {
  const whole = skills.map(lineOf);

  if (sizeOf(whole) <= room) return whole;
  const cut = (length: number) =>
    skills.map((skill) =>
      lineOf(
        skill.description.length <= length
          ? skill
          : { ...skill, description: `${skill.description.slice(0, length)}…` },
      ),
    );

  let length = Math.max(...skills.map(({ description }) => description.length));
  while (length > 0 && sizeOf(cut(length)) > room) length -= 10;

  return [...cut(Math.max(0, length)), 'Some descriptions are cut short here.'];
}

/** What a subagent is told of the worktree it works in. */
const aboutWorktree = ({ path, clone, branch }: Worktree, url: string | undefined) =>
  [
    `You work in \`~/${path}\`, a Git worktree of your own on the branch \`${branch}\`${url ? ` of ${url}` : ''}. Your commands and relative paths start there.`,
    `It began at the last commit of \`~/${clone}\`, the checkout of the agent that made you, with a copy of ignored files such as installed packages and \`.env\`. What that agent had not committed isn't there. Leave that checkout alone.`,
    'Commit what you do on this branch: that agent takes it from there. Its stashes are in your `git stash list` too, so commit instead of using `git stash`.',
    `A copied file that holds an absolute path may still lead to \`~/${clone}\` instead of your files. When a tool seems to run other code than yours, look for that and make the file again.`,
  ].join(' ');

const words = (text: string) => text.split(/[\s/'"`;&|()<>=:,]+/).filter((word) => word !== '');

/**
 * Whether a shell command names every folder on the way to `folder`, in order: `cat app/ios/x` does, and so does
 * `cd app && cat ios/x`. A command that only happens to hold the words brings the folder's instructions early, no more.
 */
function names(command: string, folder: string): boolean {
  const way = words(folder);
  let at = 0;
  for (const word of words(command)) if (word === way[at]) at++;

  return at === way.length;
}

const instructionsIn = (entry: Entry): Instructions => {
  if (entry.kind === 'notice') return entry.notice.instructions ?? [];

  return isResult(entry) ? (entry.result.instructions ?? []) : [];
};

/**
 * What a chat's agent is told beyond its system prompt: its base repository, the `AGENTS.md` files of its repositories, and which skills and MCP
 * servers there are. It goes at the end of the transcript, never into the system prompt, so the model's cache holds. What the agent has
 * already is read from the transcript itself, so after a summary or a rewind it gets again what it lost.
 */
export class Guidance {
  readonly #host: Host;
  readonly #own: OwnSkills;
  // The files the agent has or is about to get, or that aren't there, in this conversation since its last summary.
  #known = { since: '', files: new Set<string>() };

  constructor(host: Host) {
    this.#host = host;
    this.#own = new OwnSkills(host.env.DATA_DIR);
  }

  #filesKnown(conversation: number, context?: readonly Entry[]): Set<string> {
    const { transcript } = this.#host;
    const since = `${conversation}:${transcript.newest(conversation, 'compaction')?.id ?? 0}`;

    if (since !== this.#known.since) {
      const entries = context ?? transcript.context(conversation);
      this.#known = { since, files: new Set(entries.flatMap(instructionsIn).map(({ path }) => path)) };
    }

    return this.#known.files;
  }

  /** Every skill the chat has. One of the owner's hides a repository's of the same name. */
  #skills(): Skill[] {
    const own = this.#own.list();
    const guidance = this.#host.store.guidance();
    const found = [...own, ...this.#host.store.checkouts().flatMap(({ path }) => guidance[path]?.skills ?? [])];

    return found.filter(({ name }, index) => found.findIndex((other) => other.name === name) === index);
  }

  /** What the agent lacks before its next answer, given what it has. By now it has read that its worktree is gone. */
  due(conversation: number, context: readonly Entry[]): Notice[] {
    const { store } = this.#host;
    const session = store.requireSession();
    if (session.worktree?.isGone) store.saveSession({ ...session, worktree: null });

    return [
      ...this.#repositoryDue(context),
      ...this.#instructionsDue(conversation, context),
      ...this.#skillsDue(conversation, context),
      ...this.#serversDue(context),
    ];
  }

  /** The repository the chat is about, unless the agent cloned it itself. Its first clone may still be under way. */
  #repositoryDue(context: readonly Entry[]): Notice[] {
    const { baseUrl, repos } = this.#host.store.repos();
    const base = repos.find(({ url }) => url === baseUrl);
    const { worktree } = this.#host.store.requireSession();

    const isKnown = context.some((entry) =>
      entry.kind === 'notice'
        ? entry.notice.source === 'repository'
        : !worktree && isResult(entry) && entry.result.toolName === 'git_clone',
    );

    if (isKnown) return [];

    if (worktree) return [{ source: 'repository', text: aboutWorktree(worktree, base?.url) }];
    if (!base) return [];

    const text =
      `This session's base repository is ${base.url}, cloned into \`${base.path}\` in your home folder. ` +
      "In a new session that clone may still be running: if the folder isn't there yet, call `git_clone` with the same URL, which is safe to repeat.";

    return [{ source: 'repository', text }];
  }

  /** The MCP servers there are. One added later is found by `tool_search`, whose tool says so. */
  #serversDue(context: readonly Entry[]): Notice[] {
    if (context.some((entry) => entry.kind === 'notice' && entry.notice.source === 'mcp')) return [];
    const text = this.#host.mcp.catalog();

    return text === undefined ? [] : [{ source: 'mcp', text }];
  }

  #instructionsDue(conversation: number, context: readonly Entry[]): Notice[] {
    const { store } = this.#host;
    const { baseUrl, repos } = store.repos();
    const base = store.requireSession().worktree ?? repos.find(({ url }) => url === baseUrl);
    const text = base && store.guidance()[base.path]?.instructions;

    if (!text) return [];
    const path = store.fromHome(posix.join(base.path, 'AGENTS.md'));
    const known = this.#filesKnown(conversation, context);

    if (known.has(path)) return [];
    known.add(path);

    return [{ source: 'instructions', text: '', instructions: [{ path, text }] }];
  }

  #skillsDue(conversation: number, context: readonly Entry[]): Notice[] {
    const shown = context.flatMap((entry) => (entry.kind === 'notice' && entry.notice.skills ? [entry.notice] : []));
    const names = new Set(shown.flatMap(({ skills }) => skills));
    const missing = this.#skills().filter(({ name, listed }) => listed && !names.has(name));

    if (missing.length === 0) return [];
    const isAfterSummary = context[0]?.kind === 'compaction';
    const loaded = isAfterSummary ? this.#loaded(conversation).filter((name) => !names.has(name)) : [];

    const lines = [
      LIST_INTRO,
      ...skillLines(missing, LIST_BYTES - sizeOf(shown.map(({ text }) => text)) - 500),
      ...(loaded.length > 0
        ? [`Loaded before the summary, so load again what you still need: ${loaded.join(', ')}.`]
        : []),
    ];

    return [
      {
        source: 'skills',
        text: `<skills>\n${lines.join('\n')}\n</skills>`,
        skills: missing.map(({ name }) => name),
      },
    ];
  }

  /** The skills the agent has loaded in this conversation. */
  #loaded(conversation: number): string[] {
    const names = this.#host.transcript
      .entries(conversation)
      .filter(isAssistant)
      .flatMap(({ message }) => toolCalls(message))
      .flatMap(({ name, arguments: args }) => (name === 'skill' && typeof args.name === 'string' ? [args.name] : []));

    return [...new Set(names)];
  }

  /**
   * The skill a name stands for. One that isn't listed is found only when a message of the person's starts with `/` and
   * its name. A repository nobody has looked at yet is looked at first.
   */
  async skill(name: string, conversation: number, signal: AbortSignal): Promise<FoundSkill | undefined> {
    const { store, transcript } = this.#host;
    const text = this.#own.text(name);

    if (text === undefined)
      for (const { path } of this.#unknownRepos())
        await learnRepo(store, await toolWorkspace(this.#host, signal), path).catch(() => undefined);

    const known = this.#skills().find((skill) => skill.name === name);

    const isAsked = () =>
      transcript
        .entries(conversation)
        .some(
          (entry) =>
            entry.kind === 'user' &&
            isPersons(entry.user) &&
            entry.user.text.trimStart().split(/\s/, 1)[0] === `/${name}`,
        );

    if (!known || !(known.listed || isAsked())) return undefined;
    if (text !== undefined) return { name, text };
    const guidance = store.guidance();
    const repo = this.#host.store
      .checkouts()
      .find(({ path }) => guidance[path]?.skills.some((skill) => skill.name === name));

    return repo && { name, repo: repo.path };
  }

  names(): string[] {
    return this.#skills()
      .filter(({ listed }) => listed)
      .map(({ name }) => name);
  }

  /** A skill's text, and where its other files are in the sandbox. One that is only text needs no sandbox. */
  async load(skill: FoundSkill, signal: AbortSignal): Promise<{ text: string; folder?: string } | undefined> {
    const { name } = skill;

    if ('text' in skill) {
      const { text } = skill;
      if (!this.#own.hasFiles(name)) return { text };

      return { text, folder: await this.#own.copy(name, await toolWorkspace(this.#host, signal), signal) };
    }

    const text = await readRepoSkill(await toolWorkspace(this.#host, signal), skill.repo, name, SKILL_BYTES);

    return text === undefined
      ? undefined
      : { text, folder: this.#host.store.fromHome(repoSkillFolder(skill.repo, name)) };
  }

  /** Repositories that weren't looked at yet. The clone of one may not be there: then a look finds nothing. */
  #unknownRepos() {
    const guidance = this.#host.store.guidance();

    return this.#host.store.checkouts().filter(({ path }) => !guidance[path]);
  }

  /**
   * `tool`, whose result also brings the `AGENTS.md` files that apply to the file it touches, or to the folders its shell
   * command names, and are new to the agent. Any call also has a repository looked at that nobody has looked at yet.
   */
  guided(tool: Tool): Tool {
    return {
      ...tool,
      run: async (asked, call) => {
        const { path, command, offset, limit } = asked.arguments;
        const isWhole = tool.name === 'write' || (tool.name === 'read' && offset === undefined && limit === undefined);
        const files = typeof path === 'string' ? [path] : this.#instructionsNamed(command);
        const claim = this.#claim(files, isWhole, call.conversationId, call.signal);

        try {
          const output = await tool.run(asked, call);
          const instructions = await claim.found;

          // The runner drops the result of a call that was stopped before it was done.
          if (call.signal.aborted && output.isError) claim.release();

          return instructions.length > 0 ? { ...output, instructions } : output;
        } catch (error) {
          await claim.found;
          claim.release();
          throw error;
        }
      },
    };
  }

  /** The deeper `AGENTS.md` files of the folders that a shell command names. */
  #instructionsNamed(command: unknown): string[] {
    if (typeof command !== 'string') return [];
    const { store } = this.#host;
    const guidance = store.guidance();
    const own = store.requireSession().worktree?.path;

    return this.#host.store.checkouts().flatMap(({ path }) =>
      (guidance[path]?.folders ?? [])
        // Its commands start in its worktree, which they need not name.
        .filter((folder) => names(command, path === own ? folder : posix.join(path, folder)))
        .map((folder) => posix.join('~', path, folder, 'AGENTS.md')),
    );
  }

  /**
   * Looks for the files that apply to `targets` and the agent doesn't have. They are taken as known at once, so that two
   * calls side by side don't both bring them, until `release` says that the agent won't get them.
   */
  #claim(targets: readonly string[], isWhole: boolean, conversation: number, signal: AbortSignal) {
    const claimed: string[] = [];
    let room = CALL_BYTES;
    const known = this.#filesKnown(conversation);

    const release = (paths: readonly string[] = claimed) => {
      for (const path of paths) known.delete(path);
    };

    const find = async (): Promise<Instructions> => {
      const { store } = this.#host;

      if (this.#host.store.checkouts().length === 0) return [];
      // Asking for the sandbox asks its provider whether it is awake, which the call beside this does as well.
      if (targets.length === 0 && this.#unknownRepos().length === 0) return [];
      const sandbox = await toolWorkspace(this.#host, signal);

      // The server stopped before it could look at the first clone.
      for (const { path } of this.#unknownRepos()) void learnRepo(store, sandbox, path).catch(() => undefined);
      const home = await sandbox.root();
      const start = { home, from: posix.join(home, store.requireSession().worktree?.path ?? '') };
      const found = await Promise.all(targets.map((target) => findFor(target, sandbox, start)));

      return found.flat();
    };

    const findFor = async (target: string, sandbox: Sandbox, start: Start): Promise<Instructions> => {
      const file = posix.relative(start.home, sandboxPath(start, target));

      const repo = this.#host.store
        .checkouts()
        .filter(({ path }) => file.startsWith(`${path}/`))
        .toSorted((a, b) => b.path.length - a.path.length)[0];

      if (!repo) return [];
      const { store } = this.#host;
      const at = (folder: string) => store.fromHome(posix.join(folder, 'AGENTS.md'));
      const itself = store.fromHome(file);
      const isOwn = isWhole && posix.basename(file) === 'AGENTS.md' && !known.has(itself);

      if (isOwn) {
        known.add(itself);
        claimed.push(itself);
      }

      const folders: string[] = [];

      for (let folder = posix.dirname(file); ; folder = posix.dirname(folder)) {
        if (!known.has(at(folder))) folders.push(folder);
        if (folder === repo.path) break;
      }

      const files = folders.map(at);

      for (const path of files) known.add(path);
      claimed.push(...files);
      const own = isOwn ? [{ path: itself }] : [];

      if (files.length === 0) return own;

      const found = await readInstructions(
        sandbox,
        repo.path,
        folders.map((folder) => posix.relative(repo.path, folder)),
      );

      // The nearest first, while they fit. The others come with a later call.
      const fits = found.map(({ file: path, text }) => ({ path: store.fromHome(posix.join(repo.path, path)), text }));
      const taken = fits.filter(({ text }) => (room -= Buffer.byteLength(text)) >= 0);
      release(fits.filter((each) => !taken.includes(each)).map(({ path }) => path));

      return [...own, ...taken.toReversed()];
    };

    const found = find().catch((): Instructions => {
      release();

      return [];
    });

    return { found, release };
  }
}
