import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import test from 'node:test';

import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import { Effect } from 'effect';

import {
  CommandOperation,
  type CommandRecord,
  judge,
  type OpenRecord,
  pollCommand,
  saveCommand,
} from '../../src/commands/records.ts';
import {
  CommandIdentity,
  commandPrefix,
  outputChunk,
  ShellProgress,
  spilled,
  supervisorCommand,
} from '../../src/commands/supervisor.ts';
import { openSandbox } from '../../src/sandboxes/index.ts';
import { storedSession } from '../support/fakes.ts';

const newIdentity = () => CommandIdentity.parse({ workspaceId: crypto.randomUUID(), operationId: crypto.randomUUID() });

function supervise(command: string, timeoutSeconds?: number, identity = newIdentity()) {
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

test('a command that ignores SIGTERM is killed two seconds after its time is up', () => {
  const started = Date.now();
  const killed = supervise("trap '' TERM; for _ in $(seq 100); do sleep 0.1; done", 0.2);
  assert.ok(Date.now() - started < 8_000, 'it did not run its 10 seconds');
  assert.deepEqual(killed.kind === 'exited' && [killed.termination, killed.exitCode], [
    'timeout',
    128 + constants.signals.SIGKILL,
  ]);
});

test('a command dispatched twice runs once: the second supervisor finds the claim of the first and stops', () => {
  const identity = newIdentity();
  const ran = commandPrefix(identity) + '.ran';
  const command = `echo ran >> ${ran}`;
  supervise(command, undefined, identity);
  const second = spawnSync('bash', ['-c', supervisorCommand(identity, { command, cwd: '/tmp' })]);
  assert.equal(second.status, 1);
  assert.equal(readFileSync(ran, 'utf8'), 'ran\n');
});

test('the output file of a command stops at 100 MB and says so', () => {
  const identity = newIdentity();
  const { outputBytes } = supervise('yes | head -c 101000000', undefined, identity);
  assert.equal(outputBytes, 101_000_000);
  const path = commandPrefix(identity) + '.log';

  try {
    const note = '\n[output truncated at 100 MB]\n';
    const { size } = statSync(path);
    assert.ok(size > 99_000_000 && size <= 100_000_000 + note.length, String(size));
    assert.equal(spawnSync('tail', ['-c', String(note.length), path]).stdout.toString(), note);
  } finally {
    rmSync(path);
  }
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

const identity = newIdentity();

const running = (
  output: string,
  outputBytes: number,
  outputNewlines: number,
  droppedEndsWithNewline = false,
  heartbeat = 1,
) =>
  ShellProgress.parse({
    kind: 'running',
    identity,
    output,
    outputBytes,
    outputNewlines,
    droppedEndsWithNewline,
    heartbeat,
  });

test('output past either spill threshold, lines or bytes, names the spill file', () => {
  const lines = (count: number) => 'x\n'.repeat(count);
  // What Pi's bash passes.
  const spill = { afterBytes: 51_200, afterLines: 2_000 };

  assert.equal(spilled(running(lines(2000), 4000, 2000), spill), false);
  assert.equal(
    spilled(running(lines(2001), 4002, 2001), spill),
    true,
    'over 2000 lines though far under the byte limit',
  );
  assert.equal(spilled(running(`${lines(2000)}x`, 4001, 2000), spill), true, 'a last line without a newline counts');
  assert.equal(spilled(running('x', 51_201, 0), spill), true);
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

  const late = running('', 0, 0, false, 0);
  const limits = { missingMs: 2500, frozenMs: 2500 };

  assert.equal(judge(record, late, limits, 60_000).kind, 'advanced');
  assert.equal(judge(record, null, limits, 60_000).kind, 'silent');
  assert.equal(judge({ ...record, kind: 'running' }, late, limits, 60_000).kind, 'silent');
});

test('a finished command replayed after a restart hands Pi the report it ended with', async (t) => {
  const identity = newIdentity();

  const env = {
    WORKSPACE_BACKEND: 'docker',
    DOCKER_SANDBOX_URL: 'http://sandbox.test',
    DOCKER_SANDBOX_TOKEN: 'dummy-token',
  } as const;

  const sandbox = openSandbox(env, { id: identity.workspaceId, provider: 'docker', sandboxId: 'test' });
  const host = { env, store: storedSession() };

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

  // SAFETY: the poll uses only the env and store members above.
  const poll = (operation: CommandOperation) =>
    Effect.runPromise(pollCommand(host as never, sandbox, operation, { every: '5 millis', deadline: 2000 }));

  saveCommand(host.store, started);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ content: JSON.stringify(ended) }));
  const first = await poll(started);
  assert.deepEqual(first.progress, ended);

  // The exit is saved and Pi never got it. The replay reads the server's own copy: the sandbox may have lost the file.
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const replayed = await poll(first.operation);
  assert.deepEqual(replayed.progress, ended);
});
