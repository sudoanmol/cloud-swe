import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { DirectoryListing } from '@cloud-swe/protocol/files';

import { sandboxTtls } from '../../src/sandboxes/settings.ts';
import { changeWorkspace } from '../../src/sandboxes/store.ts';
import { background, commands, run, stop } from '../support/background-rig.ts';
import { hold, lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model, refusal, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

const { idle: IDLE_TTL } = sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS: 120, BOAT_IDLE_MINUTES: 15 }, 'docker');

const files = (rig: Rig, sessionId: string) => rig.api(`/v1/sessions/${sessionId}/files`);

const renewals = (rig: Rig, workspaceId: string) =>
  rig
    .requests('POST', new RegExp(`^/workspaces/${workspaceId}/ttl$`))
    .filter(({ body }) => body.includes(`"ttlSeconds":${IDLE_TTL}`)).length;

test('a read wakes a sleeping sandbox with no run, and each read sets its idle deadline', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const box = session.workspace.id;
  await rig.sandbox(box, '/stop', '{}');
  assert.equal(await rig.boxState(box), 'stopped');

  const woken = await files(rig, session.id);
  assert.equal(woken.status, 200, await woken.clone().text());
  assert.equal(DirectoryListing.parse(await woken.json()).path, '', 'the workspace root, listed');
  assert.equal(await rig.boxState(box), 'running');
  assert.equal(renewals(rig, box), 1, 'the wake set the idle deadline');

  const after = await rig.session(session.id);
  assert.equal(after.run.kind, 'idle', 'no run started');
  assert.equal(after.workspace.state, 'running');

  // A read of a running sandbox pushes its deadline out again, by the same amount.
  assert.equal((await files(rig, session.id)).status, 200);
  assert.equal(renewals(rig, box), 2);
});

test('a message leaves a paused sandbox asleep, also at a full cap, and counts as activity', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1', KEEPALIVE_INTERVAL_SECONDS: '1' });

  const session = await rig.create();
  const box = session.workspace.id;
  await rig.sandbox(box, '/stop', '{}');
  changeWorkspace(rig.services().db, box, (entry) => ({ ...entry, lastActiveAt: new Date(0).toISOString() }));

  // The answer takes longer than a keep-alive tick, and the last one comes after the run. Neither must wake it.
  rig.setAnswer(async () => {
    await setTimeout(1500);

    return modelAnswer(model.id, []);
  });
  await rig.run(session.id, 'What is a monad?');
  await setTimeout(1500);
  assert.equal(await rig.boxState(box), 'stopped');
  await rig.services().sweep();
  assert.equal(await rig.boxState(box), 'stopped', 'the sweep leaves the sandbox of a chat in use');

  await rig.create();
  await rig.run(session.id, 'And a functor?');
  assert.deepEqual(rig.requests('POST', new RegExp(`^/workspaces/${box}/resume$`)), []);
});

test('a tool call waits for a sandbox something else is waking', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const box = session.workspace.id;
  await rig.sandbox(box, '/stop', '{}');
  const resume = hold('request', ({ path }) => path === `/workspaces/${box}/resume`);
  rig.setIntercept(resume.intercept);

  try {
    // The resume is counted, so the sandbox already reads as running to the server, and it still sleeps.
    const read = files(rig, session.id);
    await resume.held();
    await rig.accepted(await rig.send(session.id, 'Look', undefined, rig.bash('printf awake')));
    // Long enough for the call to have run in a sandbox that isn't there yet.
    await setTimeout(500);
    resume.release();
    await rig.settled(session.id);
    assert.equal(rig.lastOutput(), 'awake');
    assert.equal((await read).status, 200);
  } finally {
    resume.release();
  }
});

test('stopping the run does not wait for the sandbox it was waking', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  await rig.sandbox(session.workspace.id, '/stop', '{}');
  const resume = hold('request', ({ path }) => path.endsWith('/resume'));
  rig.setIntercept(resume.intercept);

  try {
    const sent = await rig.send(session.id, 'Look', undefined, rig.bash('true'));
    const { runId } = await rig.accepted(sent);
    await resume.held();
    await rig.cancelled(await rig.cancel(session.id, runId));
    assert.equal((await rig.settled(session.id)).run.kind, 'cancelled');
  } finally {
    resume.release();
  }
});

test('a sandbox a tool wakes is looked after at once: a stop asked for in its sleep is carried out', async () => {
  // At the production interval the next keep-alive tick is two minutes away.
  await using rig = await lifecycleRig();

  const session = await rig.create();
  await run(rig, session, [background('echo $$ > sleeper.pid; exec sleep 600')]);
  const [asleep] = await commands(rig, session.id);
  assert.ok(asleep);
  await waitFor(() => sandboxFile(session.workspace.id, 'sleeper.pid'));
  await rig.sandbox(session.workspace.id, '/stop', '{}');
  await stop(rig, session, asleep.id);

  await run(rig, session, [rig.bash('true')]);
  await waitFor(
    () => sandboxRun(session.workspace.id, 'kill -0 "$(cat sleeper.pid)" 2>/dev/null && echo running || echo ended'),
    ({ output }) => output.trim() === 'ended',
  );
});

test('a read is refused on a full cap and on a deleted sandbox, and wakes or makes nothing', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

  const asleep = await rig.create();
  await rig.sandbox(asleep.workspace.id, '/stop', '{}');
  // The creation finds the cap full by stored state, checks the provider, and takes the sleeping sandbox's slot.
  const awake = await rig.create();

  assert.deepEqual(await refusal(await files(rig, asleep.id)), { status: 409, code: 'sandbox_limit_reached' });
  assert.equal(await rig.boxState(asleep.workspace.id), 'stopped');
  assert.equal(await rig.boxState(awake.workspace.id), 'running');

  // A deleted sandbox is never replaced by a read.
  const creates = rig.creates().length;
  assert.equal((await rig.sandbox(asleep.workspace.id, '', undefined, 'DELETE')).status, 200);
  assert.deepEqual(await refusal(await files(rig, asleep.id)), { status: 409, code: 'sandbox_deleted' });
  assert.equal(rig.creates().length, creates);
  assert.equal((await rig.session(asleep.id)).workspace.id, asleep.workspace.id);
});

// SandboxCap.RenewResumes.cfg's ordering: the wake counts the sandbox, the read runs, it pauses, an inspect gives its
// slot to another sandbox, and then the renew lands. The renew must leave it asleep, or two would run under a cap of one.
test('a renew that lands after the woken sandbox paused and lost its slot leaves it asleep', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1' });
  let other: Awaited<ReturnType<Rig['create']>> | undefined;

  try {
    const session = await rig.create();
    const box = session.workspace.id;
    await rig.sandbox(box, '/stop', '{}');

    rig.setIntercept(async ({ method, path }, forward) => {
      if (other || method !== 'POST' || path !== `/workspaces/${box}/ttl`) return undefined;
      await rig.sandbox(box, '/stop', '{}');
      other = await rig.create();

      return forward();
    });

    // The read ran while the sandbox was awake; the renew after it found it paused again and its slot taken.
    const read = await files(rig, session.id);
    assert.equal(read.status, 200, await read.clone().text());
    assert.ok(other, 'the other sandbox took the slot while the renew waited');
    assert.equal(await rig.boxState(box), 'stopped', 'the renew left it asleep');
    assert.equal(await rig.boxState(other.workspace.id), 'running');
  } finally {
    rig.setIntercept(() => undefined);
  }
});
