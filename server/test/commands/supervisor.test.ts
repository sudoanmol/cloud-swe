import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import test from 'node:test';

import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';
import { Effect } from 'effect';

import { CommandOperation, pollCommand, saveCommand } from '../../src/commands/records.ts';
import { type CommandRecord, judge, type OpenRecord } from '../../src/commands/state.ts';
import { CommandIdentity, commandPrefix, ShellProgress, supervisorCommand } from '../../src/commands/supervisor.ts';
import { openSandbox } from '../../src/sandboxes/index.ts';
import { storedSession } from '../support/fakes.ts';
import { waitFor } from '../support/rig.ts';

const HERE = { records: '/tmp' };

const newIdentity = () => CommandIdentity.parse({ workspaceId: crypto.randomUUID(), operationId: crypto.randomUUID() });

function supervise(command: string, timeoutSeconds?: number, identity = newIdentity()) {
  const run = spawnSync('bash', ['-c', supervisorCommand(HERE, identity, { command, cwd: '/tmp', timeoutSeconds })], {
    timeout: 20_000,
  });

  assert.equal(run.status, 0, run.stderr.toString());

  return ShellProgress.parse(JSON.parse(readFileSync(commandPrefix(HERE, identity) + '.json', 'utf8')));
}

test('supervisor handles exit, timeout, and a background child holding stdout', () => {
  const free = supervise('sleep 0.3; printf finished');
  assert.equal(free.kind, 'exited');

  if (free.kind === 'exited') assert.deepEqual([free.termination, free.exitCode, free.output], ['exit', 0, 'finished']);

  const bounded = supervise('sleep 10', 0.2);
  assert.equal(bounded.kind, 'exited');

  if (bounded.kind === 'exited') assert.equal(bounded.termination, 'timeout');

  const holder = supervise('sleep 15 & echo $! > child; printf started');
  const child = readFileSync('/tmp/child', 'utf8').trim();
  try {
    // Reject zombie state (`Z`) as well: an unreaped child still has `/proc/<pid>` after `sleep 15` finishes.
    const status = readFileSync(`/proc/${child}/status`, 'utf8');
    assert.doesNotMatch(status, /^State:\s+Z/m, 'completion follows the shell, not its background child');
  } finally {
    try {
      process.kill(Number(child), 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
  assert.equal(holder.kind, 'exited');

  if (holder.kind === 'exited')
    assert.deepEqual([holder.termination, holder.exitCode, holder.output], ['exit', 0, 'started']);
});

test('a command that ignores SIGTERM is killed two seconds after its time is up', () => {
  // Left alone it would exit with 0.
  const killed = supervise("trap '' TERM; for _ in $(seq 100); do sleep 0.1; done", 0.2);
  assert.deepEqual(killed.kind === 'exited' && [killed.termination, killed.exitCode], [
    'timeout',
    128 + constants.signals.SIGKILL,
  ]);
});

test('a stop also ends what ignores SIGTERM in the background of a shell that is gone', async () => {
  const pid = `/tmp/${crypto.randomUUID()}`;
  const ignoring = `(trap '' TERM; echo $BASHPID > ${pid}; exec sleep 30) > /dev/null 2>&1 & sleep 30`;
  const stopped = supervise(ignoring, 0.5);
  assert.equal(stopped.kind === 'exited' && stopped.termination, 'timeout');
  const status = `/proc/${readFileSync(pid, 'utf8').trim()}/status`;
  await waitFor(() => !existsSync(status) || /^State:\s+Z/m.test(readFileSync(status, 'utf8')), Boolean);
});

test('a supervisor that is asked to end stops its command, which is not deaf to signals itself', async () => {
  const identity = newIdentity();
  const command = "grep SigBlk /proc/self/status; trap 'echo asked; exit 7' TERM; while :; do sleep 0.1; done";
  const supervisor = spawn('bash', ['-c', `exec ${supervisorCommand(HERE, identity, { command, cwd: '/tmp' })}`]);
  const report = () => ShellProgress.parse(JSON.parse(readFileSync(commandPrefix(HERE, identity) + '.json', 'utf8')));
  await waitFor(
    () => existsSync(commandPrefix(HERE, identity) + '.json') && report().output.includes('SigBlk'),
    Boolean,
  );
  const ended = once(supervisor, 'exit');
  supervisor.kill('SIGTERM');
  await ended;

  const stopped = report();
  assert.deepEqual(stopped.kind === 'exited' && [stopped.termination, stopped.exitCode], ['cancelled', 7]);
  assert.match(stopped.output, /^SigBlk:\s0+\n[^]*asked\n/);
});

test('half an emoji in a command does not keep it from running', () => {
  assert.equal(supervise("printf 'a\ud83d'").output, 'a\ufffd');
});

test('a command dispatched twice runs once: the second supervisor finds the claim of the first and stops', () => {
  const identity = newIdentity();
  const ran = commandPrefix(HERE, identity) + '.ran';
  const command = `echo ran >> ${ran}`;
  supervise(command, undefined, identity);
  const second = spawnSync('bash', ['-c', supervisorCommand(HERE, identity, { command, cwd: '/tmp' })]);
  assert.equal(second.status, 1);
  assert.equal(readFileSync(ran, 'utf8'), 'ran\n');
});

test('the output file of a command stops at 100 MB and says so', () => {
  const identity = newIdentity();
  const { outputBytes } = supervise('yes | head -c 101000000', undefined, identity);
  assert.equal(outputBytes, 101_000_000);
  const path = commandPrefix(HERE, identity) + '.log';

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

test('the supervisor counts every newline, also of the text it dropped', () => {
  const short = supervise("printf 'a\\nb\\nc'");
  assert.deepEqual([short.output, short.outputNewlines], ['a\nb\nc', 2]);

  // More than the kept window, so its head is dropped.
  const full = Array.from({ length: 20_000 }, (_, index) => `${index + 1}\n`).join('');
  const long = supervise('seq 1 20000');

  assert.equal(long.outputBytes, Buffer.byteLength(full));
  assert.equal(long.outputNewlines, 20_000);
  assert.ok(Buffer.byteLength(long.output) <= BACKGROUND_LIMITS.liveBytes);
  assert.equal(full.endsWith(long.output), true);
});

const identity = newIdentity();

test("a prepared command's first progress advances it, even a heartbeat 0 read long after it was saved", () => {
  const record: OpenRecord & Extract<CommandRecord, { kind: 'prepared' }> = {
    kind: 'prepared',
    identity,
    stoppedBy: null,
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
    heartbeat: 0,
  });
  const limits = { missingMs: 2500, frozenMs: 2500 };

  assert.equal(judge(record, late, limits, 60_000).kind, 'reported');
  assert.equal(judge(record, null, limits, 60_000).kind, 'silent');
  assert.equal(judge({ ...record, kind: 'running' }, late, limits, 60_000).kind, 'silent');
});

test('a command whose end is heard is read at once, and a replay after a restart answers with the same report', async (t) => {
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
    exitCode: 0,
    termination: 'exit',
  });

  const started = CommandOperation.parse({
    record: {
      kind: 'running',
      identity,
      stoppedBy: null,
      heartbeat: 1,
      lastSeenAt: Date.UTC(2026, 0, 1),
      output: '',
      outputBytes: 0,
    },
    call: { entryId: 1, callId: 'call' },
    messageOperationId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    startedAt: '2026-01-01T00:00:00.000Z',
    intent: '{}',
    handedOver: false,
  });

  // SAFETY: the poll uses only the env and store members above.
  const poll = (operation: CommandOperation, heard?: Promise<void>) =>
    Effect.runPromise(pollCommand(host as never, sandbox, operation, { every: '10 minutes', ended: heard }));

  saveCommand(host.store, started);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ content: JSON.stringify(ended) }));
  const heard = Promise.withResolvers<void>();
  const polling = poll(started, heard.promise);
  heard.resolve();
  const first = await polling;
  assert.deepEqual(first.progress, ended);

  // The exit is saved, and the call never answered. The replay reads the server's own copy: the sandbox may have lost the file.
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const replayed = await poll(first.operation);
  assert.deepEqual(replayed.progress, ended);
});
