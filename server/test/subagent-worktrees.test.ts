/**
 * Path: server/test/subagent-worktrees.test.ts
 * Used by: pnpm test.
 * Purpose: Workers in their own Git worktrees: two run at once, each on its own branch with its own Compose project, both report back once, and a worktree pushes through the Git proxy as the bot.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { branchSuffix } from '../src/git/repos.ts';
import { createSession, getSession, gitWorker, send, settled } from './git-env.ts';
import { FakeGitHub } from './github-fake.ts';
import { toolResults } from './provider-request.ts';
import { runEnded, sandboxFile, sandboxRun, waitFor } from './rig.ts';
import { modelRequest, subagentCall, toolCall } from './subagent-model.ts';

const probe = 'pwd; git branch --show-current; echo "compose=[$COMPOSE_PROJECT_NAME]"';

test(
  'two workers run at once in their own worktrees and report once each, and a worktree pushes through the proxy',
  { timeout: 180_000 },
  async () => {
    const fake = await FakeGitHub.create();
    await fake.repo('octo', 'hello');
    const bodies: string[] = [];
    let release = () => {};
    const bothAsked = new Promise<void>((resolve) => (release = resolve));
    const asked = new Set<string>();

    const worker = await gitWorker(
      fake,
      8820,
      async (body) => {
        const request = modelRequest(body);

        if (request.orchestrator && request.last.includes('Spawn two'))
          return [
            subagentCall({ action: 'spawn', name: 'a', task: 'Work in a' }),
            subagentCall({ action: 'spawn', name: 'b', task: 'Work in b' }),
            toolCall('bash', { command: probe }),
          ];

        if (request.orchestrator && request.last.includes('Status')) return [subagentCall({ action: 'status' })];

        const task = /Work in (a|b)/.exec(request.last)?.[1];

        if (request.orchestrator || !task) return [];
        // Each worker's first request waits for the other's: both are asking the model at the same time.
        asked.add(task);

        if (asked.size === 2) release();
        await bothAsked;

        return [toolCall('bash', { command: `${probe}; echo from-${task} > from-${task}.txt` })];
      },
      bodies,
    );

    try {
      const session = await createSession(worker.api, 'https://github.com/octo/hello');
      const workspace = session.workspace.id;
      await waitFor(() => sandboxFile(workspace, 'hello/README'));
      const root = (await sandboxRun(workspace, 'pwd')).output.trim();
      const suffix = branchSuffix(session.id);

      await send(worker.api, session.id, 'Spawn two');

      const reports = async () => {
        const all = (await getSession(worker.api, session.id)).threads;

        return all.length === 3 && all.every(runEnded) ? all : undefined;
      };

      const threads = await waitFor(reports, undefined, 60_000);
      const both = (body: string) => body.includes('[subagent a answered]') && body.includes('[subagent b answered]');
      await waitFor(() => bodies.find(both), undefined, 60_000);
      await settled(worker.api, session.id);

      // The orchestrator itself is in no Compose project of a worker.
      const spawnRound = toolResults(bodies.find((body) => body.includes('Started a')) ?? '');
      assert.match(spawnRound.at(-1)?.output ?? '', /compose=\[\]/);

      for (const name of ['a', 'b']) {
        const thread = threads.find((each) => each.name === name);
        const path = `.cloud-swe/worktrees/${name}`;
        const branch = `cloud-swe/${name}-${suffix}`;
        assert.equal(thread?.cwd, path);
        assert.deepEqual(thread?.worktree, { repoPath: 'hello', path, branch });

        // Its commands run in its worktree, on its branch, in its own Compose project.
        const ran = toolResults(bodies.find((body) => body.includes(`from-${name} > from-${name}.txt`)) ?? '').at(-1);
        assert.equal(ran?.output.trim(), `${root}/${path}\n${branch}\ncompose=[swe-${name}]`);
        assert.equal(await sandboxFile(workspace, `${path}/from-${name}.txt`), `from-${name}\n`);
      }

      // Each answer reached the orchestrator once, as a report from its worker.
      const reported = bodies.at(-1) ?? '';
      assert.equal(reported.split('[subagent a answered]').length - 1, 1);
      assert.equal(reported.split('[subagent b answered]').length - 1, 1);

      await send(worker.api, session.id, 'Status');
      await settled(worker.api, session.id);
      assert.equal(
        toolResults(bodies.at(-1) ?? '').at(-1)?.output,
        [
          `a: completed; worktree .cloud-swe/worktrees/a on branch cloud-swe/a-${suffix}`,
          `b: completed; worktree .cloud-swe/worktrees/b on branch cloud-swe/b-${suffix}`,
        ].join('\n'),
      );

      // The worktree shares the clone's proxy, bot identity and co-author hook. This sandbox mounts /workspace noexec,
      // so Git skips the hook here; git-access.test.ts runs it.
      const pushed = await sandboxRun(
        workspace,
        [
          'cd .cloud-swe/worktrees/a',
          'git add from-a.txt && git commit -qm "from a"',
          `git push -q origin HEAD:refs/heads/cloud-swe/a-${suffix}`,
          'git rev-parse HEAD',
          'git log -1 --format=%an',
          'git config --get hook.cloud-swe-co-author.command',
          'grep -c Co-authored-by "$(git rev-parse --git-common-dir)/hooks/prepare-commit-msg"',
        ].join(' && '),
      );

      assert.equal(pushed.code, 0, pushed.output);
      const [tip, author, hook, credited] = pushed.output.trim().split('\n').slice(-4);
      assert.equal(await fake.sha('octo', 'hello', `cloud-swe/a-${suffix}`), tip);
      assert.equal(author, 'cloud-swe[bot]');
      assert.match(hook ?? '', /prepare-commit-msg/);
      assert.equal(credited, '1');
    } finally {
      await worker.close();
    }
  },
);
