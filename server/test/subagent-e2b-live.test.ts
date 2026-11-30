/**
 * Path: server/test/subagent-e2b-live.test.ts
 * Used by: pnpm test.
 * Purpose: A subagent's worktree on a real E2B sandbox: created from a checkout, a worker's command runs in it with its Compose project and survives a pause and resume, and cleanup removes it; runs only with pnpm test --e2b, and is billed.
 */

import assert from 'node:assert/strict';
import { posix } from 'node:path';
import test from 'node:test';

import { SessionCreation, WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { Sandbox } from 'e2b';
import { Effect } from 'effect';

import { createWorktree, removeWorktree, worktreePath } from '../src/git/worktrees.ts';
import { dispatchRemoteCommand, runRemoteCommand, sandboxRoot } from '../src/sandbox/remote.ts';
import { supervisorCommand, threadVars } from '../src/sandbox/runner.ts';
import {
  deleteWorkspace,
  inspectWorkspace,
  provisionWorkspace,
  resumeWorkspace,
  waitForWorkspace,
} from '../src/workspaces/index.ts';
import { configuredModel } from './runtime.ts';
import { commandExited, newCommand } from './sandbox-live.ts';

// Billed: runs only with WORKSPACE_BACKEND=e2b, and the sandbox it creates is deleted.
const live = process.env.WORKSPACE_BACKEND === 'e2b';
const apiKey = process.env.E2B_API_KEY;
const env = { E2B_API_KEY: apiKey, WORKSPACE_BACKEND: 'e2b' } as const;
const run = <Value, Failure>(effect: Effect.Effect<Value, Failure>) => Effect.runPromise(effect);

test(
  'on E2B a worktree is created, a worker’s command runs in it and survives a pause and resume, and it is removed',
  { skip: !live, timeout: 300_000 },
  async () => {
    const creation = SessionCreation.parse({
      request: { operationId: crypto.randomUUID() },
      template: 'cloud-swe',
      model: configuredModel,
      sessionId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    });

    const sandboxId = await run(provisionWorkspace(env, creation, crypto.randomUUID()));

    try {
      const workspace = WorkspaceRecord.parse({
        id: creation.workspaceId,
        sessionId: creation.sessionId,
        provider: 'e2b',
        sandboxId,
      });

      assert.equal(await run(waitForWorkspace(env, sandboxId)), 'running');
      const root = await sandboxRoot(env, workspace);

      // A local checkout stands in for a clone: the worktree only needs a repository with a commit.
      const init = await runRemoteCommand(
        env,
        workspace,
        'git init -q -b main hello && cd hello && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m first 2>&1',
        undefined,
        30_000,
      );

      assert.equal(init.exitCode, 0, init.stdout);
      const worktree = { repoPath: 'hello', path: worktreePath('w'), branch: 'cloud-swe/w-live' };
      assert.deepEqual(await createWorktree(env, workspace, worktree), { ok: true, dirty: false });

      // The worker's command, as its bash tool dispatches it: in its worktree, in its own Compose project.
      const identity = newCommand(workspace);

      const thread = {
        id: crypto.randomUUID(),
        kind: 'subagent',
        name: 'w',
        parentThreadId: creation.sessionId,
        conversationId: '2',
        title: null,
        cwd: worktree.path,
        worktree,
        createdAt: creation.createdAt,
      } as const;

      const script = 'sleep 15; pwd; git branch --show-current; echo "compose=$COMPOSE_PROJECT_NAME"';
      const input = { command: script, cwd: posix.join(root, worktree.path) };
      await dispatchRemoteCommand(
        env,
        workspace,
        supervisorCommand(identity, input, undefined, threadVars(thread)),
        AbortSignal.timeout(20_000),
      );

      assert.equal(await Sandbox.pause(sandboxId, { apiKey }), true);
      assert.equal(await run(inspectWorkspace(env, sandboxId)), 'stopped');
      await run(resumeWorkspace(env, sandboxId, 300));

      const done = await commandExited(env, workspace, identity);
      assert.equal(done.kind === 'exited' && done.exitCode, 0, done.output);
      assert.equal(done.output.trim(), `${root}/${worktree.path}\ncloud-swe/w-live\ncompose=swe-w`);

      assert.deepEqual(await removeWorktree(env, workspace, worktree, { deleteBranch: true, force: false }), {
        ok: true,
      });

      const left = await runRemoteCommand(
        env,
        workspace,
        `test ! -e ${worktree.path} && git -C hello branch --list 'cloud-swe/*' | wc -l`,
        undefined,
        30_000,
      );

      assert.equal(left.stdout.trim(), '0', left.stdout);
    } finally {
      await run(deleteWorkspace(env, sandboxId));
    }
  },
);
