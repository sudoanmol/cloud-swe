import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { z } from 'zod';

import { sandboxTtls } from '../../src/sandboxes/settings.ts';
import {
  background,
  script,
  commands,
  commandPath,
  output,
  stop,
  run,
  FAST_COMMANDS,
} from '../support/background-rig.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { call, refusal, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';
import { DockerTtl } from '../support/sandbox-tools.ts';

const KEEPALIVE = { ...FAST_COMMANDS, KEEPALIVE_INTERVAL_SECONDS: '1' };

// The deadline a run's final tick sets: never longer than a running sandbox's, so 3 s with this interval.
const FINAL_TTL_SECONDS = sandboxTtls(
  {
    KEEPALIVE_INTERVAL_SECONDS: Number(KEEPALIVE.KEEPALIVE_INTERVAL_SECONDS),
    BOAT_IDLE_MINUTES: 15,
  },
  'docker',
).idle;

/** Reads of a command's progress file in the sandbox, which only a refresh makes. */
const progressReads = (rig: Rig, commandId: string) =>
  rig.log.filter(
    ({ method, path, search }) => method === 'GET' && path.endsWith('/file') && search.includes(commandId),
  );

/** The PIDs among `pids` that are still alive (zombies count as dead). */
async function alive(workspaceId: string, pids: string[]) {
  const script = `for p in ${pids.join(' ')}; do if [ -e /proc/$p ] && ! grep -q 'State:.*Z' /proc/$p/status; then echo $p; fi; done`;
  const { output } = await sandboxRun(workspaceId, script);

  return output.split('\n').filter(Boolean);
}

const pidsOf = async (workspaceId: string, ...files: string[]) =>
  Promise.all(files.map(async (file) => (await waitFor(() => sandboxFile(workspaceId, file))).trim()));

// "line-1\n" to "line-12000\n" then "ready\n": about 117 KB, past the 64 KB live window.
const LINES = Array.from({ length: 12_000 }, (_, index) => `line-${index + 1}\n`).join('') + 'ready\n';

test('a background command outlives its run, is refreshed by every keep-alive tick and by nothing after, and reads in byte slices', async () => {
  await using rig = await lifecycleRig(KEEPALIVE);

  const session = await rig.create();
  const id = session.workspace.id;
  const start = background(`seq 1 12000 | sed 's/^/line-/'; echo ready; exec sleep 600`);
  const quick = background('sleep 0.8; echo done');

  // The second command exits while the run is still busy, and a tick sees it without any tool looking.
  const stream = await rig.events(session.id);
  script(rig, [start], [quick], [call('bash', { command: 'sleep 2.5' })]);
  await rig.accepted(await rig.send(session.id, 'go'));

  const during = await stream.until((snapshot) =>
    snapshot.session.backgroundCommands.some((command) => command.state === 'exited'),
  );

  assert.equal(during.session.run.kind, 'running', 'a keep-alive tick saw the exit during the run');
  await stream.close();

  const done = await rig.settled(session.id);
  assert.equal(done.run.kind, 'completed');
  const [first] = rig.results();
  assert.match(first?.output ?? '', /^Background command [0-9a-f-]{36}: (running|starting)/);
  const [exited, running] = await commands(rig, session.id);
  assert.equal(exited?.state, 'exited');
  assert.equal(running?.state, 'running');
  assert.ok(running);

  // The run's final tick refreshes the command once more, then nothing reads the sandbox again.
  const ttls = () =>
    rig.log.flatMap(({ method, path, body }, index) =>
      method === 'POST' && path.endsWith('/ttl') && DockerTtl.parse(JSON.parse(body)).ttlSeconds === FINAL_TTL_SECONDS
        ? [index]
        : [],
    );

  const final = await waitFor(ttls, (list) => list.length > 0);
  const after = () => progressReads(rig, running.id).filter((read) => rig.log.indexOf(read) > (final[0] ?? 0));
  await waitFor(after, (reads) => reads.length > 0);

  // The final tick left a deadline of three intervals. On E2B each live read pushes it to 5 minutes; the double
  // doesn't, so the test pushes it out itself before reading.
  await rig.sandbox(id, '/ttl', JSON.stringify({ ttlSeconds: 60 }));

  // Live reads: the window holds the newest 64 KB, and offsets slice it exactly.
  const whole = await waitFor(
    () => output(rig, session, running.id),
    (read) => read.outputBytes === LINES.length,
  );

  assert.equal(whole.live, true);
  assert.equal(whole.command.state, 'running', 'still running long after its run ended');
  assert.equal(whole.offset + whole.text.length, LINES.length);
  assert.equal(whole.skippedBytes, whole.offset);
  assert.ok(whole.skippedBytes > 0);
  assert.equal(whole.text, LINES.slice(whole.offset));

  const tail = await output(rig, session, running.id, LINES.length - 100);
  assert.deepEqual([tail.offset, tail.skippedBytes, tail.text], [LINES.length - 100, 0, LINES.slice(-100)]);
  assert.equal((await output(rig, session, running.id, LINES.length)).text, '');

  const settledReads = progressReads(rig, running.id).length;
  const resumes = rig.requests('POST', /\/resume$/).length;
  // A quiet period: past a keep-alive interval in which nothing may read the command.
  await setTimeout(1500);
  assert.equal(progressReads(rig, running.id).length, settledReads, 'nothing polls a background command');
  assert.equal(rig.requests('POST', /\/resume$/).length, resumes, 'nor keeps its sandbox awake');
  assert.notEqual((await commands(rig, session.id))[1]?.checkedAt, null);

  // Asleep, a read returns the saved tail and never touches the sandbox.
  await rig.sandbox(id, '/stop', '{}');
  const before = rig.log.length;
  const saved = await output(rig, session, running.id);
  assert.equal(saved.live, false);
  assert.ok(saved.text.length > 0 && saved.text.length <= 8192 && LINES.endsWith(saved.text));
  assert.equal(saved.offset, LINES.length - saved.text.length);
  assert.deepEqual(
    rig.log.slice(before).filter(({ path }) => path.endsWith('/file') || path.endsWith('/resume')),
    [],
  );
  assert.equal(await rig.boxState(id), 'stopped');

  const missing = await rig.api(`${commandPath(session, crypto.randomUUID())}/output`);
  assert.deepEqual(await refusal(missing), { status: 404, code: 'background_command_not_found' });
});

test('cancelling a run leaves its commands running; a stop by the route or bash_stop ends the process group, and a stop while asleep happens at the next wake-up', async () => {
  await using rig = await lifecycleRig(KEEPALIVE);

  const session = await rig.create();
  const id = session.workspace.id;
  const group = (name: string) => `echo $$ > ${name}.pid; sleep 600 & echo $! > ${name}-child.pid; wait`;

  script(rig, [background(group('a')), background(group('b'))], [call('bash', { command: 'sleep 30' })]);
  const receipt = await rig.accepted(await rig.send(session.id, 'go'));
  await waitFor(
    () => rig.session(session.id),
    (s) => s.backgroundCommands.length === 2 && s.backgroundCommands.every(({ state }) => state === 'running'),
  );

  await rig.cancelled(await rig.cancel(session.id, receipt.runId));
  assert.equal((await rig.settled(session.id)).run.kind, 'cancelled');

  // The two start in parallel, so their order in the list is not fixed: find each by its command.
  const listed = await commands(rig, session.id);
  const a = listed.find(({ command }) => command.includes('a.pid'));
  const b = listed.find(({ command }) => command.includes('b.pid'));
  assert.ok(a && b);
  assert.equal((await output(rig, session, a.id)).command.state, 'running', 'cancelling a run stops none');
  const aPids = await pidsOf(id, 'a.pid', 'a-child.pid');
  const bPids = await pidsOf(id, 'b.pid', 'b-child.pid');
  assert.deepEqual(await alive(id, [...aPids, ...bPids]), [...aPids, ...bPids]);

  const stopped = await stop(rig, session, a.id);
  assert.equal(stopped.state, 'exited');

  if (stopped.state === 'exited') assert.deepEqual([stopped.termination, stopped.stoppedBy], ['stopped', 'user']);
  assert.deepEqual(await alive(id, aPids), [], 'the shell and its child are gone');
  assert.deepEqual(await stop(rig, session, a.id), stopped, 'a second stop changes nothing');

  await run(rig, session, [call('bash_stop', { id: b.id })]);
  assert.match(rig.lastOutput(), /stopped by the agent/);
  const agentStopped = (await commands(rig, session.id)).find((command) => command.id === b.id);
  assert.equal(agentStopped?.state === 'exited' && agentStopped.stoppedBy, 'agent');
  assert.deepEqual(await alive(id, bPids), []);

  // Asleep: wait for the run's final keep-alive tick so it doesn't race the stop check below.
  const ttlsBefore = rig.requests('POST', /\/ttl$/).length;
  await run(rig, session, [background('echo $$ > c.pid; exec sleep 600')]);
  await waitFor(
    async () => rig.requests('POST', /\/ttl$/).length,
    (count) => count > ttlsBefore,
  );
  const [asleep] = await commands(rig, session.id);
  assert.ok(asleep);
  const cPids = await pidsOf(id, 'c.pid');
  await rig.sandbox(id, '/stop', '{}');
  const before = rig.log.length;
  const marked = await stop(rig, session, asleep.id);
  assert.deepEqual(marked.state === 'running' && marked.stopping, true, 'the stop is waiting for a wake-up');
  assert.deepEqual(
    rig.log.slice(before).filter(({ path }) => path.endsWith('/resume') || path.endsWith('/file')),
    [],
    'and never touched the sandbox',
  );
  assert.equal(await rig.boxState(id), 'stopped');

  await run(rig, session, [rig.bash('true')]);

  const ended = await waitFor(
    () => output(rig, session, asleep.id),
    (read) => read.command.state === 'exited',
  );

  assert.deepEqual(ended.command.state === 'exited' && [ended.command.termination, ended.command.stoppedBy], [
    'stopped',
    'user',
  ]);
  assert.deepEqual(await alive(id, cPids), []);

  const missing = await rig.api(`${commandPath(session, crypto.randomUUID())}/stop`, {});
  assert.equal(missing.status, 404);
});

test('nine parallel starts leave eight running and one refusal; bash_output lists and reads from an offset; a timeout ends one; the 20 newest ended are kept', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  await run(
    rig,
    session,
    Array.from({ length: 9 }, () => background('sleep 600')),
  );
  const results = rig.results();
  assert.equal(results.length, 9);
  assert.equal(results.filter((result) => result.isError).length, 1);
  assert.match(results.find((result) => result.isError)?.output ?? '', /8 background commands are already running/);
  const listed = await commands(rig, session.id);
  assert.equal(listed.length, 8);
  assert.ok(listed.every(({ state }) => state === 'running' || state === 'starting'));

  const other = await rig.create();
  await run(rig, other, [background('sleep 600')]);
  assert.match(rig.lastOutput(), /Background command/);
  const [started] = await commands(rig, other.id);
  assert.ok(started);
  assert.equal((await output(rig, other, started.id)).command.state, 'running');

  // bash_output lists the commands, and reads from a byte offset.
  await run(rig, other, [call('bash_output', {})]);
  assert.match(rig.lastOutput(), new RegExp(`${started.id} — running`));
  await run(rig, other, [background('printf abcdef; exec sleep 600')]);
  const [printer] = await commands(rig, other.id);
  assert.ok(printer);

  await waitFor(
    () => output(rig, other, printer.id),
    (read) => read.outputBytes === 6,
  );

  await run(rig, other, [call('bash_output', { id: printer.id, offset: 2 })]);
  assert.match(rig.lastOutput(), /Output bytes 2–6 of 6\.\ncdef\nNext offset: 6$/);

  // Both answers name the file with all of it, for when the server has forgotten the command.
  const { entries } = await rig.history(other.id);
  const cards = entries.flatMap((entry) => (entry.kind === 'tool' ? [entry] : []));

  for (const name of ['bash_background', 'bash_output']) {
    const { log } = z.object({ log: z.string() }).parse(cards.findLast((card) => card.name === name)?.details);
    assert.equal(await sandboxFile(other.workspace.id, log), 'abcdef');
  }

  // A read is cut to what is kept of a tool's answer, so the text arrives whole with the offset that follows it:
  // one line longer than a read, then more lines than a read holds.
  await run(rig, other, [background(`head -c 60000 /dev/zero | tr '\\0' x; exec sleep 600`)]);
  const [wide] = await commands(rig, other.id);
  assert.ok(wide);
  await waitFor(
    () => output(rig, other, wide.id),
    (read) => read.outputBytes === 60_000,
  );
  await run(rig, other, [call('bash_output', { id: wide.id, offset: 0 })]);
  assert.match(rig.lastOutput(), /Output bytes 0–50000 of 60000\.\nx{50000}\nNext offset: 50000$/);

  await run(rig, other, [background('seq 1 5000; exec sleep 600')]);
  const [tall] = await commands(rig, other.id);
  assert.ok(tall);
  await waitFor(
    () => output(rig, other, tall.id),
    (read) => read.outputBytes === 23_893,
  );
  await run(rig, other, [call('bash_output', { id: tall.id, offset: 0 })]);
  const firstRead = rig.lastOutput();
  const nextOffset = Number(/\nNext offset: (\d+)$/.exec(firstRead)?.[1]);
  assert.match(firstRead, /of 23893\.\n1\n2\n[\d\n]*\n1990\n\nNext offset: \d+$/, 'the first 1,990 lines, whole');
  await run(rig, other, [call('bash_output', { id: tall.id, offset: nextOffset })]);
  assert.match(rig.lastOutput(), /of 23893\.\n1991\n1992\n/, 'and the next read goes on');
  await run(rig, other, [call('bash_output', { id: tall.id })]);
  assert.match(rig.lastOutput(), /of 23893\.\n3011\n[\d\n]*\n5000\n\nNext offset: 23893$/, 'the newest');

  // A timeout ends a command as timed out.
  await run(rig, other, [call('bash_background', { command: 'sleep 30', timeout: 0.3 })]);
  const [timed] = await commands(rig, other.id);
  assert.ok(timed);

  const expired = await waitFor(
    () => output(rig, other, timed.id),
    (read) => read.command.state === 'exited',
  );

  assert.equal(expired.command.state === 'exited' && expired.command.termination, 'timeout');

  // 21 commands end, and the session keeps the 20 newest.
  const busy = await rig.create();

  for (const count of [8, 8, 5]) {
    await run(
      rig,
      busy,
      Array.from({ length: count }, () => background('true')),
    );

    for (const { id } of (await commands(rig, busy.id)).filter(({ state }) => state !== 'exited')) {
      await waitFor(
        () => output(rig, busy, id),
        (read) => read.command.state === 'exited',
      );
    }
  }

  assert.equal((await commands(rig, busy.id)).length, 20);
});
