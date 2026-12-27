import assert from 'node:assert/strict';
import test from 'node:test';

import type { CommandIdentity } from '../../src/commands/supervisor.ts';
import { commandSession, lifecycleRig } from '../support/lifecycle-rig.ts';
import { call, waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress, sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';
import { DockerCommand } from '../support/sandbox-tools.ts';

test('shell receipts survive lost dispatch responses and a restart; timeout and cancellation stop remote work', async () => {
  await using rig = await lifecycleRig();
  let loseReceipt = false;
  const dispatches = () => rig.dispatches().map(({ body }) => commandIdentity(body));

  rig.setIntercept(async (request, forward) => {
    if (!loseReceipt || !request.path.endsWith('/commands')) return undefined;
    loseReceipt = false;
    await forward();

    return new Response('receipt lost after execution began', { status: 503 });
  });

  const progress = (index: number) =>
    waitFor(async () => {
      const identity = dispatches()[index];

      return identity ? commandProgress(identity) : undefined;
    });

  const session = await rig.create();
  const state = () => rig.session(session.id);
  const settled = () => rig.settled(session.id);

  const send = async (command: string, limit?: { timeout: number }) =>
    rig.accepted(await rig.send(session.id, 'Run the next command', undefined, call('bash', { command, ...limit })));

  loseReceipt = true;
  await send('printf once >> launches.txt; sleep 0.3; cat launches.txt');
  assert.equal((await settled()).run.kind, 'completed');
  assert.equal(dispatches().length, 1, 'a missing dispatch receipt never redispatches the shell');
  assert.doesNotMatch(
    DockerCommand.parse(JSON.parse(rig.dispatches()[0]?.body ?? '{}')).command,
    /"timeoutSeconds"/,
    'no default timeout',
  );
  assert.match(rig.lastOutput(), /once/);

  await send('printf restart-once >> restart.txt; printf before-restart; sleep 2; cat restart.txt');
  assert.equal((await progress(1)).kind, 'running');
  await rig.restart();
  assert.equal((await settled()).run.kind, 'completed');
  assert.equal(dispatches().length, 2, 'restart reattaches to the UUID job, not another command POST');
  assert.match(rig.bodies.at(-1) ?? '', /before-restartrestart-once/);
  assert.doesNotMatch(rig.bodies.at(-1) ?? '', /restart-oncerestart-once/);

  await send('printf timeout-start; sleep 10; printf must-not-finish', { timeout: 0.25 });
  assert.equal((await settled()).run.kind, 'completed', 'the model receives a tool error and can answer');
  const timed = await progress(2);
  assert.equal(timed.kind, 'exited');

  if (timed.kind === 'exited') assert.equal(timed.termination, 'timeout');
  assert.doesNotMatch(timed.output, /must-not-finish/);
  assert.match(rig.lastOutput(), /timed out/);

  const active = await send('printf cancel-start; sleep 10; printf must-not-survive');
  assert.equal((await progress(3)).kind, 'running');
  const cancelId = crypto.randomUUID();
  const cancel = async () => rig.cancelled(await rig.cancel(session.id, active.runId, cancelId));
  const receipt = await cancel();
  const stopped = await progress(3);
  assert.equal(stopped.kind, 'exited');

  if (stopped.kind === 'exited') assert.equal(stopped.termination, 'cancelled');
  assert.doesNotMatch(stopped.output, /must-not-survive/);
  assert.equal((await state()).run.kind, 'cancelled');
  assert.deepEqual(await cancel(), receipt);
  assert.equal(dispatches().length, 4);
  await send('printf successor');
  assert.equal((await settled()).run.kind, 'completed');
  assert.deepEqual(await cancel(), receipt);
  assert.equal(dispatches().length, 5, 'stale cancellation never targets successor work');
});

const FAST_LIMITS = { COMMAND_SILENCE_MS: '2500', COMMAND_STOP_MS: '1500' };

test('a dispatch lost in transit ends as lost, frees the session, and cannot run if it arrives late', async () => {
  let dropped: string | undefined;
  let attempts = 0;

  await using session = await commandSession(({ path, body }) => {
    if (!path.endsWith('/commands')) return undefined;
    attempts++;

    if (attempts === 1) {
      dropped = body;

      return new Response('connection lost before a receipt', { status: 503 });
    }

    return undefined;
  }, FAST_LIMITS);

  await session.send('printf ran > late.txt');
  assert.equal((await session.settled()).run.kind, 'completed');
  assert.equal(attempts, 1, 'a lost receipt never redispatches the shell');
  assert.equal(session.lastResult()?.isError, true);
  assert.match(session.lastOutput(), /start couldn't be confirmed/);

  assert.ok(dropped);
  const identity = commandIdentity(dropped);

  await session.sandbox(identity.workspaceId, '/commands', dropped);

  const late = await waitFor(
    () => commandProgress(identity),
    (current) => current?.kind === 'exited',
  );

  assert.equal(late?.kind === 'exited' ? late.termination : undefined, 'cancelled');
  assert.equal(await sandboxFile(identity.workspaceId, 'late.txt'), undefined, 'the late command never ran');

  await session.send();
  assert.equal((await session.settled()).run.kind, 'completed');
});

test('a killed supervisor ends as lost, whether watched or cancelled, and new work proceeds', async () => {
  let identity: ReturnType<typeof CommandIdentity.parse> | undefined;

  // Far enough apart that a cancel which waited out the watch limit (about 5.5 s) is told from one that did not (about 1 s).
  await using session = await commandSession(
    ({ path, body }) => {
      if (path.endsWith('/commands')) identity = commandIdentity(body);

      return undefined;
    },
    { COMMAND_SILENCE_MS: '6000', COMMAND_STOP_MS: '1000' },
  );

  await session.send('printf started; kill -9 $PPID; sleep 30');
  assert.equal((await session.settled()).run.kind, 'completed');
  assert.equal(session.lastResult()?.isError, true);
  assert.match(session.lastOutput(), /stopped reporting/);

  const first = identity;
  const active = await session.send('kill -9 $PPID; sleep 30');
  // The command has started, and so kills its reporter, before the cancel.
  const found = await waitFor(async () => (identity === first ? undefined : identity));
  await waitFor(() => commandProgress(found));
  const started = Date.now();
  const cancelled = await session.cancel(active.runId);
  assert.equal(cancelled.status, 202, await cancelled.clone().text());
  assert.ok(Date.now() - started < 3_000, 'cancellation does not wait out the watch limit');
  assert.equal((await session.settled()).run.kind, 'cancelled');

  await session.send('printf successor');
  assert.equal((await session.settled()).run.kind, 'completed');
  assert.match(session.lastOutput(), /successor/);
});

test('stopping the server leaves a running command as it is, and starts one afterwards that was not sent yet', async () => {
  let unreachable = false;
  let github: PromiseWithResolvers<void> | undefined;
  let asked = false;

  await using rig = await lifecycleRig();
  rig.setIntercept(async ({ host, path }) => {
    if (host === 'api.github.com' && github) {
      asked = true;
      await github.promise;
    }

    return unreachable && path.endsWith('/file') ? new Response(null, { status: 503 }) : undefined;
  });

  const { id, workspace } = await rig.create();
  await rig.accepted(await rig.send(id, 'Run it', undefined, rig.bash('printf x >> runs.txt; sleep 2; cat runs.txt')));
  const identity = commandIdentity((await waitFor(() => rig.dispatches()[0])).body);
  await waitFor(() => commandProgress(identity));

  // Nothing tells the new server about the command yet, and still the chat is not stuck on it.
  await rig.restart(async () => {
    unreachable = true;
  });
  assert.equal((await rig.session(id)).run.kind, 'running');
  const steer = { operationId: crypto.randomUUID(), text: 'And then stop', mode: 'steer' };
  await rig.accepted(await rig.api(`${rig.conversation(id)}/messages`, steer));
  unreachable = false;
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal(await sandboxFile(workspace.id, 'runs.txt'), 'x');
  assert.equal(rig.dispatches().length, 1);

  // A chat's first command waits for GitHub's answer before it is sent.
  github = Promise.withResolvers();
  asked = false;
  const other = await rig.create();
  await rig.accepted(await rig.send(other.id, 'Run it', undefined, rig.bash('printf y >> runs.txt; cat runs.txt')));
  await waitFor(() => asked, Boolean);
  setTimeout(() => github?.resolve(), 200);
  await rig.restart();
  assert.equal((await rig.settled(other.id)).run.kind, 'completed');
  assert.equal(await sandboxFile(other.workspace.id, 'runs.txt'), 'y');
  assert.equal(rig.dispatches().length, 2);
});

test('a command is read the moment it ends, and polled as before when its connection drops', async () => {
  await using rig = await lifecycleRig();
  const reads = () => rig.requests('GET', /\/file$/).length;
  const { id } = await rig.create();

  const readsFor = async (command: string) => {
    const before = reads();
    await rig.run(id, 'go', rig.bash(command));

    return reads() - before;
  };

  assert.equal(await readsFor('printf quick'), 1, 'one read, once there is something to read');
  assert.match(rig.lastOutput(), /quick/);

  rig.setIntercept(async ({ path }, forward) => {
    if (!path.endsWith('/commands')) return undefined;
    await forward();

    return new Response('');
  });

  assert.ok((await readsFor('sleep 1.2; printf dropped')) > 1);
  assert.match(rig.lastOutput(), /dropped/);
  assert.equal(rig.dispatches().length, 2);
});

test('after a restart, commands that still run are waited for while their sandbox sleeps and nothing can wake it', async () => {
  let isOut = false;
  // Long enough that the start of the background command is cut off by the restart as well.
  await using rig = await lifecycleRig({ BACKGROUND_START_WAIT_MS: '60000' });
  rig.setIntercept(({ path }) =>
    isOut && /\/(file|resume)$/.test(path) ? new Response('unreachable', { status: 503 }) : undefined,
  );
  const { id, workspace } = await rig.create();
  const box = workspace.id;
  assert.equal((await sandboxRun(box, 'git init -q hello')).code, 0);

  /** Three calls whose commands were sent when the server restarts, with the sandbox asleep or gone. */
  const cutOff = async (action: '/stop' | '') => {
    const sent = rig.dispatches().length;
    const calls = [
      call('bash', { command: 'printf x >> runs.txt; sleep 2; cat runs.txt', timeout: 4 }),
      call('git_clone', { url: 'https://github.com/octo/hello' }),
      call('bash', { command: 'printf y >> background.txt; sleep 60', background: true }),
    ];
    // Nobody hears how they went.
    isOut = true;
    await rig.accepted(await rig.send(id, 'Go', undefined, calls));
    await waitFor(
      () => rig.dispatches().length,
      (count) => count === sent + calls.length,
    );
    await waitFor(() => sandboxFile(box, 'background.txt'));
    await waitFor(() => sandboxFile(box, 'runs.txt'));
    await rig.sandbox(box, action, action ? '{}' : undefined, action ? 'POST' : 'DELETE');
    // The server has seen it, as it would when the app looks.
    await rig.services().workspaces.state(id, box, true);
    await rig.restart();

    return sent + calls.length;
  };

  const sent = await cutOff('/stop');
  const asked = rig.bodies.length;
  // For longer than the first command may take, whose time begins once its sandbox is reached.
  await Bun.sleep(20_000);
  assert.ok(rig.requests('POST', /\/resume$/).length >= 2);
  assert.equal((await rig.session(id)).run.kind, 'running');
  assert.equal(rig.bodies.length, asked, 'the agent is told nothing yet');
  isOut = false;
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.deepEqual(
    rig.results().map(({ output, isError }) => [output.split(/[\n:]/)[0]?.replace(/ [0-9a-f-]{36}/, ''), isError]),
    [
      ['x', true],
      ['Cloned https', false],
      ['Background command', false],
    ],
  );
  // How it really ended. Unlike a virtual machine's, the clock here goes on while the sandbox sleeps.
  assert.match(rig.results()[0]?.output ?? '', /timed out after 4 seconds/);
  assert.equal(rig.dispatches().length, sent, 'nothing is sent again');
  assert.equal(await sandboxFile(box, 'background.txt'), 'y');

  await cutOff('');
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.results().at(-3)?.output ?? '', /sandbox was deleted, which ended this command/);
});
