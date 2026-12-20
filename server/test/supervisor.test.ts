/**
 * Path: server/test/supervisor.test.ts
 * Used by: bun run test.
 * Purpose: Runs the real command supervisor script locally (exit, timeout, signals and output counts), and checks the rules that turn its progress into Pi's output, spill path and verdicts, and that a finished command's replay reads back the report it ended with.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { CommandIdentity, type CommandRecord } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import { CommandOperation, ShellProgress } from '@cloud-swe/protocol/tools';
import { Effect } from 'effect';

import { judge, type OpenRecord, pollCommand, saveCommand } from '../src/sandbox/command-records.ts';
import { commandPrefix, outputChunk, spilled, supervisorCommand } from '../src/sandbox/runner.ts';
import { memoryStorage } from './fakes.ts';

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

test('a shell killed by a signal exits with 128 plus its number, as bash reports it', () => {
  const killed = supervise('kill -KILL $$');
  assert.equal(killed.kind, 'exited');

  if (killed.kind === 'exited') assert.deepEqual([killed.termination, killed.exitCode], ['exit', 137]);
});

test('the supervisor counts every newline and says whether the text it dropped ended with one', () => {
  const short = supervise("printf 'a\\nb\\nc'");
  assert.deepEqual([short.output, short.outputNewlines, short.droppedEndsWithNewline], ['a\nb\nc', 2, false]);

  // More than the kept window, so its head is dropped.
  const full = Array.from({ length: 20_000 }, (_, index) => `${index + 1}\n`).join('');
  const long = supervise('seq 1 20000');

  assert.equal(long.outputBytes, Buffer.byteLength(full));
  assert.equal(long.outputNewlines, 20_000);
  assert.ok(Buffer.byteLength(long.output) <= BACKGROUND_LIMITS.liveBytes);
  assert.equal(full.endsWith(long.output), true);
  assert.equal(long.droppedEndsWithNewline, full.at(-long.output.length - 1) === '\n');
});

const identity = CommandIdentity.parse({ workspaceId: crypto.randomUUID(), operationId: crypto.randomUUID() });

const running = (output: string, outputBytes: number, outputNewlines: number, droppedEndsWithNewline = false) =>
  ShellProgress.parse({
    kind: 'running',
    identity,
    output,
    outputBytes,
    outputNewlines,
    droppedEndsWithNewline,
    heartbeat: 1,
  });

test('output past either spill threshold, lines or bytes, names the spill file', () => {
  const lines = (count: number) => 'x\n'.repeat(count);

  assert.equal(spilled(running(lines(2000), 4000, 2000)), false);
  assert.equal(spilled(running(lines(2001), 4002, 2001)), true, 'over 2000 lines though far under the byte limit');
  assert.equal(spilled(running(`${lines(2000)}x`, 4001, 2000)), true, 'a last line without a newline counts');
  assert.equal(spilled(running('x', 51_201, 0)), true);
  assert.equal(spilled(running('x', 60, 0), { afterBytes: 50, afterLines: 10 }), true, "the caller's thresholds rule");
});

test("output that outran the kept window reaches Pi as an exact skip, only within Pi's window", () => {
  const window = { maxBytes: 51_200, maxLines: 2000, minIntervalMs: 0, bytesPerSecond: 1 };
  const kept = 'y\n'.repeat(30_000);
  const progress = running(kept, 100_000, 40_000, true);

  assert.deepEqual(outputChunk(progress, { bytes: 10, newlines: 5 }, window), {
    text: kept,
    skipped: { bytes: 100_000 - 10 - 60_000, newlines: 40_000 - 5 - 30_000, endsWithNewline: true },
    lost: false,
  });

  // Without a window Pi wants every chunk, so the gap can only be reported.
  assert.deepEqual(outputChunk(progress, { bytes: 10, newlines: 5 }, undefined), { text: kept, lost: true });

  // What fits in the kept window is delivered as it is, from where the last delivery stopped.
  assert.deepEqual(outputChunk(running('abcdef', 106, 0), { bytes: 103, newlines: 0 }, window), {
    text: 'def',
    lost: false,
  });
});

test("a prepared command's first progress advances it, even a heartbeat 0 read long after it was saved", () => {
  const record: OpenRecord & Extract<CommandRecord, { kind: 'prepared' }> = {
    kind: 'prepared',
    identity,
    cancelRequested: false,
    heartbeat: 0,
    lastSeenAt: 0,
    output: '',
    outputBytes: 0,
  };

  const late = ShellProgress.parse({
    kind: 'running',
    identity,
    output: '',
    outputBytes: 0,
    outputNewlines: 0,
    droppedEndsWithNewline: false,
    heartbeat: 0,
  });

  const limits = { missingMs: 2500, frozenMs: 2500 };

  assert.equal(judge(record, late, limits, 60_000).kind, 'advanced');
  assert.equal(judge(record, null, limits, 60_000).kind, 'silent');
  assert.equal(judge({ ...record, kind: 'running' }, late, limits, 60_000).kind, 'silent');
});

test('a finished command replayed after a restart hands Pi the report it ended with', async (t) => {
  const identity = CommandIdentity.parse({ workspaceId: crypto.randomUUID(), operationId: crypto.randomUUID() });
  const workspace = { id: identity.workspaceId, sessionId: crypto.randomUUID(), provider: 'docker', sandboxId: 'test' };

  const host = {
    env: {
      WORKSPACE_BACKEND: 'docker',
      DOCKER_SANDBOX_URL: 'http://sandbox.test',
      DOCKER_SANDBOX_TOKEN: 'dummy-token',
    },
    storage: memoryStorage(),
  };

  // Output that outran the kept window, so the counts can't be worked out again from the text that is left.
  const ended = ShellProgress.parse({
    kind: 'exited',
    identity,
    output: 'the last line\n',
    outputBytes: 70_000,
    outputNewlines: 3_000,
    droppedEndsWithNewline: true,
    exitCode: 0,
    termination: 'exit',
  });

  const started = CommandOperation.parse({
    record: {
      kind: 'running',
      identity,
      cancelRequested: false,
      heartbeat: 1,
      lastSeenAt: Date.now(),
      output: '',
      outputBytes: 0,
    },
    nativeTaskId: 1,
    toolCallId: 'call',
    messageOperationId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    intent: '{}',
  });

  // SAFETY: the poll uses the env and storage members above only, and validates its stored records itself.
  const poll = (operation: CommandOperation) =>
    Effect.runPromise(pollCommand(host as never, workspace as never, operation, { every: '5 millis', deadline: 2000 }));

  // SAFETY: as for poll.
  await saveCommand(host as never, started);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ content: JSON.stringify(ended) }));
  const first = await poll(started);
  assert.deepEqual(first.progress, ended);

  // The exit is saved and Pi never got it. The replay reads the Thread's own copy: the sandbox may have lost the file.
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const replayed = await poll(first.operation);
  assert.deepEqual(replayed.progress, ended);
});
