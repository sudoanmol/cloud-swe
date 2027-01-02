import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { FAST_COMMANDS, background, commands, output, run } from '../support/background-rig.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress, sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

/** When the supervisor of a running command last reported. */
async function beat(identity: Parameters<typeof commandProgress>[0]) {
  const progress = await commandProgress(identity);
  assert.ok(progress?.kind === 'running');

  return progress.heartbeat;
}

test('a start whose dispatch never arrived never runs and ends lost; a restart keeps tracking a running one', async () => {
  await using rig = await lifecycleRig(FAST_COMMANDS);

  const session = await rig.create();
  let dropped = 0;

  rig.setIntercept(({ path, body }) => {
    if (!path.endsWith('/commands') || !body.includes('counter.txt')) return undefined;
    dropped++;

    return new Response('lost before it ran', { status: 503 });
  });

  await run(rig, session, [background('echo ran >> counter.txt')]);
  assert.equal(dropped, 1);
  assert.match(rig.lastOutput(), /starting/);
  const [unconfirmed] = await commands(rig, session.id);
  assert.ok(unconfirmed);

  // oxlint-disable-next-line tests/no-real-time-wait -- waits past the 2.5 s silence limit on the live server.
  await setTimeout(3_200);
  const lost = await output(rig, session, unconfirmed.id);

  assert.match(lost.command.state === 'lost' ? lost.command.reason : '', /couldn't be confirmed/);
  assert.equal(await sandboxFile(session.workspace.id, 'counter.txt'), undefined, 'it never ran');
  assert.equal(dropped, 1, 'and was never sent again');

  await run(rig, session, [background('sleep 2; echo finished')]);
  const [later] = await commands(rig, session.id);
  assert.ok(later);
  await rig.restart();

  const finished = await waitFor(
    () => output(rig, session, later.id),
    (read) => read.command.state === 'exited',
  );

  assert.equal(finished.command.state === 'exited' && finished.command.exitCode, 0);
  assert.equal(finished.text, 'finished\n');
});

test('a long pause is not silence, a killed supervisor ends its command lost, and a deleted sandbox ends it with a notice to the agent', async () => {
  await using rig = await lifecycleRig(FAST_COMMANDS);

  const session = await rig.create();
  const id = session.workspace.id;
  await run(rig, session, [background('while true; do echo tick; sleep 0.2; done')]);
  const [ticking] = await commands(rig, session.id);
  assert.ok(ticking);
  await output(rig, session, ticking.id);

  await rig.sandbox(id, '/stop', '{}');
  // oxlint-disable-next-line tests/no-real-time-wait -- waits past the 2.5 s silence limit while sandbox is asleep.
  await setTimeout(3_200);
  const asleep = await output(rig, session, ticking.id);
  assert.equal(asleep.live, false);

  // A tool wakes it, as in real use; the keep-alive tick that follows is the first look after the gap.
  await run(rig, session, [rig.bash('true')]);
  const resumed = await output(rig, session, ticking.id);
  assert.deepEqual(
    [resumed.live, resumed.command.state],
    [true, 'running'],
    'a wake-up past the silence limit is not silence',
  );

  // Wait for the ticking command to print more after the wake-up.
  const growing = await waitFor(
    () => output(rig, session, ticking.id),
    (read) => read.command.state === 'running' && read.outputBytes > asleep.outputBytes,
  );

  assert.equal(growing.command.state, 'running');

  // Its last heartbeats before dying come after the server's last look, so the next look sees progress it never
  // saw: that alone must not count as alive.
  const sent = rig.dispatches().find(({ body }) => body.includes(ticking.id));
  assert.ok(sent);
  const identity = commandIdentity(sent.body);
  const seen = await beat(identity);
  await waitFor(
    () => beat(identity),
    (now) => now > seen,
  );

  // The image has no pkill. The bracket keeps this script's own command line from matching.
  const supervisor = `[s]upervise .*${ticking.id}`;

  const kill = await sandboxRun(
    id,
    `for d in /proc/[0-9]*; do tr '\\0\\n' '  ' < $d/cmdline 2>/dev/null | grep -q '${supervisor}' && kill -9 \${d#/proc/} && echo killed; done`,
  );

  assert.match(kill.output, /killed/);

  // oxlint-disable-next-line tests/no-real-time-wait -- waits past the 2.5 s silence limit so one look ends the dead command.
  await setTimeout(3_200);
  const silent = await output(rig, session, ticking.id);

  assert.match(
    silent.command.state === 'lost' ? silent.command.reason : '',
    /stopped reporting/,
    'one look long after its supervisor died ends it',
  );

  await run(rig, session, [background('sleep 600 # the server')]);
  const [server] = await commands(rig, session.id);
  assert.ok(server);

  assert.equal((await rig.sandbox(id, '', undefined, 'DELETE')).status, 200);

  // Reading its output finds the sandbox gone and ends it, before any message replaces the sandbox.
  const ended = (await output(rig, session, server.id)).command;
  assert.equal(ended.state, 'lost');
  assert.match(ended.state === 'lost' ? ended.reason : '', /sandbox was deleted/);

  // The next message replaces the sandbox, and the agent still hears which commands ended with it.
  await run(rig, session);
  const notice = rig.bodies.find((body) => body.includes('ended with the old sandbox'));
  assert.ok(notice?.includes(`sleep 600 # the server (background command ${server.id})`));
});
