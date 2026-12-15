/**
 * Path: server/test/supervisor.test.ts
 * Used by: pnpm test.
 * Purpose: Runs the real command supervisor script locally: exit, timeout, and background stdout-holder drain.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { CommandIdentity } from '@cloud-swe/protocol';
import { ShellProgress } from '@cloud-swe/protocol/tools';

import { commandPrefix, supervisorCommand } from '../src/sandbox/runner.ts';

function supervise(command: string, timeoutSeconds?: number) {
  const identity = CommandIdentity.parse({ workspaceId: crypto.randomUUID(), operationId: crypto.randomUUID() });

  const run = spawnSync('bash', ['-c', supervisorCommand(identity, { command, cwd: '/tmp', timeoutSeconds })], {
    timeout: 20_000,
  });

  assert.equal(run.status, 0, run.stderr.toString());

  return ShellProgress.parse(JSON.parse(readFileSync(commandPrefix(identity) + '.json', 'utf8')));
}

test('supervisor handles exit, timeout, and a background child holding stdout', () => {
  const free = supervise('sleep 0.3; printf finished');
  assert.equal(free.kind, 'exited');

  if (free.kind === 'exited') assert.deepEqual([free.termination, free.exitCode, free.output], ['exit', 0, 'finished']);

  const bounded = supervise('sleep 10', 0.2);
  assert.equal(bounded.kind, 'exited');

  if (bounded.kind === 'exited') assert.equal(bounded.termination, 'timeout');

  const started = Date.now();
  const holder = supervise('sleep 15 & printf started');
  assert.ok(Date.now() - started < 5_000, 'completion follows the shell, not its background child');
  assert.equal(holder.kind, 'exited');

  if (holder.kind === 'exited')
    assert.deepEqual([holder.termination, holder.exitCode, holder.output], ['exit', 0, 'started']);
});
