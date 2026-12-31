import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { z } from 'zod';

import { Guidance } from '../../src/guidance/guidance.ts';
import { learnRepo } from '../../src/guidance/repo-files.ts';
import { type Entry, modelMessage } from '../../src/harness/entries.ts';
import { PERSON, type Sender } from '../../src/harness/said.ts';
import { defineTool, runCall, type ToolCallContext } from '../../src/harness/tools.ts';
import type { Sandbox } from '../../src/sandboxes/index.ts';
import { skillTool } from '../../src/tools/skill.ts';
import { baseRepo, storedSession, transcriptOf, userSaid } from '../support/fakes.ts';
import { waitFor } from '../support/rig.ts';

const REPO = 'https://github.com/octo/app';

type Touch = { tool?: string; offset?: number; command?: string; fails?: boolean; stops?: boolean };

const skillFile = (name: string, description: string, more = '') =>
  `---\nname: ${name}\ndescription: ${description}\n${more}---\n\nHow to ${name}.\n`;

const write = async (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
};

/** A chat's guidance over folders of this machine: `sandbox` and `own` are the files there and the owner's skills. */
async function guidanceRig(files: Record<string, string>, own: Record<string, string> = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'guidance-')));
  const [root, data] = [join(home, 'sandbox'), join(home, 'data')];
  await mkdir(root);
  await write(root, files);
  await write(join(data, 'skills'), own);
  const store = storedSession();
  store.saveRepos(baseRepo(REPO, 'app'));
  const transcript = transcriptOf(store);
  const { conversationId } = store.requireSession();
  // How often the sandbox was needed.
  let used = 0;
  let catalog: string | undefined;

  const sandbox = {
    root: async () => root,
    exec: async (command: string) => {
      used++;

      try {
        return { exitCode: 0, stdout: execFileSync('bash', ['-c', command], { cwd: root, encoding: 'utf8' }) };
      } catch {
        return { exitCode: 1, stdout: '' };
      }
    },
    mkdir: (path: string) => mkdir(path, { recursive: true }),
    write: (path: string, content: string) => writeFile(path, content),
  } as unknown as Sandbox;

  const host = {
    env: { DATA_DIR: data },
    mcp: { catalog: () => catalog },
    store,
    transcript,
    workspaces: { binding: async () => sandbox },
  } as unknown as ConstructorParameters<typeof Guidance>[0];

  let guidance = new Guidance(host);

  const call = (): ToolCallContext => ({
    ref: { entryId: 1, callId: crypto.randomUUID() },
    conversationId,
    runId: 'run',
    operationId: 'operation',
    signal: new AbortController().signal,
    progress: () => {},
  });

  /** Uses a tool, saves its result and says which instructions came with it: those it showed itself in brackets. */
  async function touch(
    path: string | undefined,
    { tool = 'edit', offset, command, fails = false, stops = false }: Touch = {},
  ) {
    const stop = new AbortController();
    const context = { ...call(), signal: stop.signal };

    const fileTool = defineTool({
      name: tool,
      description: tool,
      parameters: z.object({
        path: z.string().optional(),
        command: z.string().optional(),
        offset: z.int().optional(),
      }),
      execute() {
        if (fails) throw new Error('No such file');
        if (stops) stop.abort();

        return { output: 'done', isError: stops };
      },
    });

    const args = {
      ...(path !== undefined && { path }),
      ...(command !== undefined && { command }),
      ...(offset !== undefined && { offset }),
    };
    const asked = { type: 'toolCall' as const, id: context.ref.callId, name: tool, arguments: args };
    const result = await runCall(guidance.guided(fileTool), asked, context);
    // As the runner does.
    if (stops) return [];
    transcript.append(conversationId, { kind: 'tool_result', call: context.ref, result });

    return (result.instructions ?? []).map(({ path: file, text }) => (text === undefined ? `(${file})` : file));
  }

  const add = () =>
    guidance.due(conversationId, transcript.context(conversationId)).map((notice) => {
      const entry = transcript.append(conversationId, { kind: 'notice', notice });

      return { source: notice.source, text: String(modelMessage(entry)?.content) };
    });

  const clone = () =>
    void execFileSync('sh', ['-c', 'mkdir -p app && cd app && git init -q && git add -A'], { cwd: root });

  return {
    skills: join(data, 'skills'),
    root,
    store,
    transcript,
    conversationId,
    used: () => used,
    clone,
    learn: () => {
      clone();

      return learnRepo(store, sandbox, 'app');
    },
    learnAgain: () => learnRepo(store, sandbox, 'app'),
    /** What the runner does before each request: adds the notices that are due. Gives the texts of all but the repository's. */
    due: () => add().flatMap(({ source, text }) => (source === 'repository' ? [] : [text])),
    /** The same, and gives the repository's. */
    repository: () => add().flatMap(({ source, text }) => (source === 'repository' ? [text] : [])),
    says: (text: string, sender: Sender = PERSON): Entry =>
      transcript.append(conversationId, { kind: 'user', user: { ...userSaid(text), ...sender } }),
    touch,
    /** The chat is a subagent with this worktree, which was looked at when it was made. */
    async worksIn(path: string) {
      const worktree = { path, clone: 'app', branch: 'subagent/fix' };
      store.saveSession({ ...store.requireSession(), worktree });
      await learnRepo(store, sandbox, path);
    },
    runs: (command: string) => touch(undefined, { tool: 'bash', command }),
    /** What the MCP servers offer from now on. */
    serve: (text: string) => void (catalog = text),
    skill: async (name: string) => {
      const context = call();
      const asked = { type: 'toolCall' as const, id: context.ref.callId, name: 'skill', arguments: { name } };
      const { content, isError } = await runCall(skillTool(guidance), asked, context);

      return { isError, text: content.map((block) => (block.type === 'text' ? block.text : '')).join('') };
    },
    summarize: (firstKept: number) =>
      transcript.append(conversationId, {
        kind: 'compaction',
        compaction: { summary: 'Earlier work.', firstKept, reason: 'threshold' },
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }),
    /** Another server takes over. */
    restart: () => void (guidance = new Guidance(host)),
    async [Symbol.asyncDispose]() {
      store.db.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('the agent is told its base repository before its first answer, and again after a summary', async () => {
  await using rig = await guidanceRig({});
  const [told = '', ...more] = rig.repository();
  assert.match(told, /https:\/\/github\.com\/octo\/app, cloned into `app`/);
  assert.deepEqual([...more, ...rig.repository()], []);
  rig.summarize(rig.says('Go on').id);
  assert.equal(rig.repository().length, 1);
});

test('nobody tells the agent of a repository that it cloned itself', async () => {
  await using rig = await guidanceRig({});
  await rig.touch('app', { tool: 'git_clone' });
  assert.deepEqual(rig.repository(), []);
});

test("a repository's AGENTS.md reaches the agent once, and again after a summary", async () => {
  await using rig = await guidanceRig({ 'app/AGENTS.md': 'Use tabs.' });
  assert.deepEqual(rig.due(), [], 'nothing is due before the clone');
  await rig.learn();
  assert.deepEqual(rig.due(), ['<project_instructions path="app/AGENTS.md">\nUse tabs.\n</project_instructions>']);
  assert.deepEqual(rig.due(), []);
  rig.restart();
  assert.deepEqual(rig.due(), []);
  rig.summarize(rig.says('Go on').id);
  assert.match(rig.due().join('\n'), /Use tabs/);
});

test('what the MCP servers offer is told once, and as it is now after a summary', async () => {
  await using rig = await guidanceRig({});
  assert.deepEqual(rig.due(), [], 'there is no server yet');
  rig.serve('tracker: 2 tools');
  assert.deepEqual(rig.due(), ['tracker: 2 tools']);
  rig.serve('tracker: 3 tools');
  assert.deepEqual(rig.due(), []);
  rig.summarize(rig.says('Go on').id);
  assert.deepEqual(rig.due(), ['tracker: 3 tools']);
});

test('a file tool brings the instructions of the folders it is in, each only once', async () => {
  await using rig = await guidanceRig({
    'app/AGENTS.md': 'Top.',
    'app/server/AGENTS.md': 'Server.',
    'app/server/src/db/AGENTS.md': 'Database.',
    'app/server/src/db/state.ts': '',
    'other/AGENTS.md': 'No repository of this chat.',
  });
  await rig.learn();
  rig.due();

  assert.deepEqual(await rig.touch('other/file.ts'), []);
  assert.deepEqual(await rig.touch('app/README'), []);
  assert.deepEqual(await rig.touch('app/server/src/db/state.ts', { fails: true }), []);
  assert.deepEqual(await rig.touch('app/server/src/db/state.ts', { stops: true }), []);
  // Side by side, one of them brings a file. The ones that failed or were stopped before took nothing.
  const both = await Promise.all([
    rig.touch('app/server/src/db/state.ts'),
    rig.touch(join(rig.root, 'app/server/x.ts')),
  ]);
  assert.deepEqual(both.flat().sort(), ['app/server/AGENTS.md', 'app/server/src/db/AGENTS.md']);
  const before = rig.used();
  assert.deepEqual(await rig.touch('app/server/src/db/other.ts'), []);
  assert.equal(rig.used(), before, 'folders that were looked at cost nothing');

  rig.restart();
  assert.deepEqual(await rig.touch('app/server/src/db/state.ts'), []);
  rig.summarize(rig.says('Go on').id);
  assert.deepEqual(await rig.touch('app/server/x.ts'), ['app/AGENTS.md', 'app/server/AGENTS.md']);
});

test('a shell command brings the instructions of the folders it names, each only once', async () => {
  await using rig = await guidanceRig({
    'app/AGENTS.md': 'Top.',
    'app/server/AGENTS.md': 'Server.',
    'app/server/test/AGENTS.md': 'Tests.',
    'app/ios/AGENTS.md': 'App.',
    'app/site/[id]/AGENTS.md': 'Page.',
    'app/node_modules/dep/AGENTS.md': 'Not in Git.',
    'app/.gitignore': 'node_modules',
  });
  await rig.learn();
  rig.due();

  assert.deepEqual(await rig.runs('cd app && git status; ls'), []);
  assert.deepEqual(await rig.runs('cat app/node_modules/dep/index.js app/iOS-notes.md'), []);
  assert.deepEqual(await rig.runs('cd app/server && sed -n 1,20p "src/x.ts"'), ['app/server/AGENTS.md']);
  assert.deepEqual(await rig.runs('cd app/server && cat test/x.test.ts; ls ../ios'), [
    'app/ios/AGENTS.md',
    'app/server/test/AGENTS.md',
  ]);
  assert.deepEqual(await rig.runs(`cat '${rig.root}/app/site/[id]/page.tsx'`), ['app/site/[id]/AGENTS.md']);
  assert.deepEqual(await rig.runs('cat app/server/test/x.test.ts app/ios/x.swift'), []);
  rig.summarize(rig.says('Go on').id);
  assert.deepEqual(await rig.runs('ls app/ios'), ['app/AGENTS.md', 'app/ios/AGENTS.md']);
});

test('a subagent with a worktree to work in gets the instructions and skills there, and not those of its clone', async () => {
  await using rig = await guidanceRig({
    'app/AGENTS.md': 'Top.',
    'app/server/AGENTS.md': 'Server.',
    'app/ios/AGENTS.md': 'App.',
    'app/.agents/skills/deploy/SKILL.md': skillFile('deploy', 'As in the clone'),
  });
  await rig.learn();
  await write(rig.root, {
    'beside/AGENTS.md': 'Top, changed.',
    'beside/server/AGENTS.md': 'Server, changed.',
    'beside/ios/AGENTS.md': 'App.',
    'beside/.agents/skills/deploy/SKILL.md': skillFile('deploy', 'As in the worktree'),
  });

  execFileSync('sh', ['-c', 'cd beside && git init -q && git add -A'], { cwd: rig.root });
  await rig.worksIn('beside');
  assert.match(rig.repository().join(), /^You work in `~\/beside`.*Leave that checkout alone/);
  rig.summarize(rig.says('Go on').id);
  const due = rig.due().join('\n');
  assert.match(due, /path="~\/beside\/AGENTS.md">\nTop, changed\./);
  assert.match(due, /deploy: As in the worktree/);
  assert.doesNotMatch(due, /Top\.|As in the clone/);
  assert.match((await rig.skill('deploy')).text, /folder="~\/beside\/\.agents\/skills\/deploy"/);

  assert.deepEqual(await rig.touch('server/new/x.ts', { tool: 'write' }), ['~/beside/server/AGENTS.md']);
  const last = rig.transcript.newest(rig.conversationId, 'tool_result');
  assert.equal(last?.kind === 'tool_result' && last.result.instructions?.[0]?.text, 'Server, changed.');
  assert.deepEqual(await rig.runs('git status'), []);
  assert.deepEqual(await rig.runs('ls ios'), ['~/beside/ios/AGENTS.md']);
});

test('an instruction file the agent reads whole or writes itself is not given to it twice', async () => {
  await using rig = await guidanceRig({ 'app/a/AGENTS.md': 'A.', 'app/b/AGENTS.md': 'B.' });

  assert.deepEqual(await rig.touch('app/a/AGENTS.md', { tool: 'read' }), ['(app/a/AGENTS.md)']);
  assert.deepEqual(await rig.touch('app/a/x.ts'), []);
  assert.deepEqual(await rig.touch('app/b/AGENTS.md', { tool: 'read', offset: 5 }), ['app/b/AGENTS.md']);
  assert.deepEqual(await rig.touch('app/c/AGENTS.md', { tool: 'write' }), ['(app/c/AGENTS.md)']);
});

test('instructions stay inside their repository and within their size', async () => {
  await using rig = await guidanceRig({
    'secret.md': 'Outside.',
    'app/big/AGENTS.md': `${'x'.repeat(40_000)}`,
    'app/linked/x': '',
    'app/inside/x': '',
  });
  await symlink('../../secret.md', join(rig.root, 'app/linked/AGENTS.md'));
  await symlink('../big/AGENTS.md', join(rig.root, 'app/inside/AGENTS.md'));

  assert.deepEqual(await rig.touch('app/linked/x'), []);
  assert.deepEqual(await rig.touch('app/inside/x'), ['app/inside/AGENTS.md']);
  const last = rig.transcript.newest(rig.conversationId, 'tool_result');
  const [given] = last?.kind === 'tool_result' ? (last.result.instructions ?? []) : [];
  assert.match(given?.text ?? '', /^x{32768}\n\[Cut at 32 KB/);
});

test('the list has the skills of the owner and the repository, and the owner wins a name', async () => {
  await using rig = await guidanceRig(
    {
      'app/.agents/skills/deploy/SKILL.md': skillFile('deploy', 'Ship it: carefully'),
      'app/.agents/skills/review/SKILL.md': skillFile('review', 'The one of the repository'),
      'app/.agents/skills/no-head/SKILL.md': 'Only text',
    },
    {
      'review/SKILL.md': skillFile('review', "The owner's: always"),
      'hidden/SKILL.md': skillFile('hidden', 'Never listed', 'disable-model-invocation: true\n'),
    },
  );

  const [first = ''] = rig.due();
  assert.match(first, /- review: The owner's: always/);
  assert.doesNotMatch(first, /hidden|deploy/);
  await rig.learn();
  const [second = ''] = rig.due();
  assert.match(second, /- deploy: Ship it: carefully/);
  assert.doesNotMatch(second, /review|no-head/);
  assert.deepEqual(rig.due(), []);
});

test('a skill that is only text needs no sandbox, and its text is never cut like other output', async () => {
  const long = `${skillFile('long', 'Long')}${'line\n'.repeat(11_000)}THE END`;
  await using rig = await guidanceRig({}, { 'long/SKILL.md': long });
  const { text, isError } = await rig.skill('long');
  assert.equal(isError, false);
  assert.match(text, /THE END\n<\/skill>$/);
  assert.equal(rig.used(), 0);
});

test('the other files of a skill are put in the sandbox, outside the repositories', async () => {
  await using rig = await guidanceRig(
    { 'app/.agents/skills/local/SKILL.md': skillFile('local', 'In the repository') },
    { 'chart/SKILL.md': skillFile('chart', 'Draws'), 'chart/scripts/draw.sh': '#!/bin/sh\necho drawn' },
  );
  const script = join(rig.skills, 'chart/scripts/draw.sh');
  await chmod(script, 0o755);
  await symlink('draw.sh', join(dirname(script), 'again.sh'));

  // Again with an older copy there.
  for (let times = 0; times < 2; times++) {
    const { text } = await rig.skill('chart');
    const folder = /folder="([^"]+)"/.exec(text)?.[1] ?? '';
    assert.equal(folder, join(rig.root, '.cloud-swe/skills/chart'));

    // As a program, so it may still be run.
    for (const name of ['draw.sh', 'again.sh'])
      assert.equal(execFileSync(join(folder, 'scripts', name), { encoding: 'utf8' }), 'drawn\n');
  }

  // Asked for before anyone looked at the repository.
  rig.clone();
  const { text } = await rig.skill('local');
  assert.match(text, /folder="app\/\.agents\/skills\/local"/);
  assert.match(text, /How to local/);
});

test('an unlisted skill is loaded only when the person asks for it, and no name leaves the folder', async () => {
  await using rig = await guidanceRig(
    {},
    { 'hidden/SKILL.md': skillFile('hidden', 'Never listed', 'disable-model-invocation: true\n'), 'SKILL.md': 'x' },
  );

  assert.equal((await rig.skill('hidden')).isError, true);
  assert.equal((await rig.skill('..')).isError, true);
  assert.equal((await rig.skill('hidden/../hidden')).isError, true);
  rig.says('Use hidden or /hidden');
  assert.equal((await rig.skill('hidden')).isError, true);
  rig.says('/hidden the thing', { from: { kind: 'message', sessionId: rig.store.requireSession().id, title: null } });
  assert.equal((await rig.skill('hidden')).isError, true);
  rig.says('/hidden the thing');
  assert.match((await rig.skill('hidden')).text, /How to hidden/);
});

test('a repository with far too many skills gets the first hundred listed', async () => {
  const name = (index: number) => `skill-${String(index).padStart(3, '0')}`;
  const files = Array.from({ length: 150 }, (_, index) => [
    `app/.agents/skills/${name(index)}/SKILL.md`,
    skillFile(name(index), 'long '.repeat(50)),
  ]);
  await using rig = await guidanceRig(Object.fromEntries(files));
  await rig.learn();
  const [list = ''] = rig.due();

  assert.ok(Buffer.byteLength(list) <= 12 * 1024, String(Buffer.byteLength(list)));
  assert.ok(list.includes(name(99)) && !list.includes(name(100)));
});

test('a repository nobody could look at is looked at by the next tool, whatever it touches', async () => {
  await using rig = await guidanceRig({ 'app/AGENTS.md': 'Be brief.' });
  rig.clone();
  await rig.runs('ls');
  await waitFor(rig.due, (told) => told.some((text) => text.includes('Be brief.')));
});

test('a look at a repository that fails leaves what is known of it', async () => {
  await using rig = await guidanceRig({ 'app/lib/AGENTS.md': 'Be brief.' });
  await rig.learn();
  const known = rig.store.guidance();
  await rename(join(rig.root, 'app/.git'), join(rig.root, 'away'));
  await assert.rejects(rig.learnAgain());
  assert.deepEqual(rig.store.guidance(), known);
});

test('a list that is too long keeps every name and says that it was cut', async () => {
  const names = Array.from({ length: 40 }, (_, index) => `skill-${index}`);
  const own = names.map((name, index) => [
    `${name}/SKILL.md`,
    skillFile(name, index === 0 ? 'Short' : 'long '.repeat(150)),
  ]);
  await using rig = await guidanceRig({}, Object.fromEntries(own));
  const [list = ''] = rig.due();

  assert.ok(Buffer.byteLength(list) <= 12 * 1024, String(Buffer.byteLength(list)));
  for (const name of names) assert.ok(list.includes(`- ${name}: `));
  assert.match(list, /- skill-0: Short\n/);
  assert.match(list, /cut short/);
});
