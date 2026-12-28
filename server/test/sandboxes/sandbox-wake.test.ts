import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { DirectoryListing } from '@cloud-swe/protocol/files';

import { sandboxTtls } from '../../src/sandboxes/settings.ts';
import { changeWorkspace, readWorkspace } from '../../src/sandboxes/store.ts';
import { background, commands, run, stop } from '../support/background-rig.ts';
import { hold, lifecycleRig, type Rig, type SandboxRequest } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model, refusal, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

const { idle: IDLE_TTL } = sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS: 120, SANDBOX_IDLE_MINUTES: 15 }, 'docker');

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

test('a message leaves a paused sandbox asleep, and counts as activity', async () => {
  await using rig = await lifecycleRig({ KEEPALIVE_INTERVAL_SECONDS: '1' });

  const session = await rig.create();
  const box = session.workspace.id;
  await rig.sandbox(box, '/stop', '{}');
  changeWorkspace(rig.services().db, box, (entry) => ({ ...entry, lastActiveAt: new Date(0).toISOString() }));

  // The answer takes longer than a keep-alive tick, which asks nothing of a sandbox that sleeps, and the last one comes
  // after the run. Neither must wake it.
  rig.setAnswer(async () => {
    // oxlint-disable-next-line tests/no-real-time-wait -- simulates slow model answer spanning a 1s keep-alive tick
    await setTimeout(1500);

    return modelAnswer(model.id, []);
  });
  await rig.run(session.id, 'What is a monad?');
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period past post-run keep-alive tick confirming sandbox stays asleep
  await setTimeout(1500);
  assert.equal(await rig.boxState(box), 'stopped');
  await rig.services().sweep();
  assert.equal(await rig.boxState(box), 'stopped', 'the sweep leaves the sandbox of a chat in use');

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
    // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming tool waits for in-flight wake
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

test('a read of a deleted sandbox is refused, and makes nothing', async () => {
  await using rig = await lifecycleRig();
  const { id, workspace } = await rig.create();
  assert.equal((await rig.sandbox(workspace.id, '', undefined, 'DELETE')).status, 200);
  assert.deepEqual(await refusal(await files(rig, id)), { status: 409, code: 'sandbox_deleted' });
  assert.equal(rig.creates().length, 1);
  assert.equal((await rig.session(id)).workspace.id, workspace.id);
});

test('a sandbox that Boat or our server clearly refused reads like one that sleeps, and one that may be there does not', async () => {
  await using rig = await lifecycleRig();
  let answer = 503;

  rig.setIntercept(({ method, path }) =>
    method === 'PUT' && /^\/workspaces\/[^/]+$/.test(path) ? new Response('no', { status: answer }) : undefined,
  );

  // A server error may follow a create that went through. A 4xx says that nothing was made.
  const unclear = await rig.create();
  answer = 400;
  const refused = await rig.create();
  assert.deepEqual([unclear.workspace.state, refused.workspace.state], ['unreachable', 'stopped']);

  rig.setIntercept(() => undefined);

  for (const { id } of [unclear, refused]) {
    await rig.run(id, 'try again', rig.bash('echo here'));
    assert.equal(rig.lastOutput(), 'here\n');
  }
});

test('a wake whose answer is lost is asked for again', async () => {
  await using rig = await lifecycleRig();
  const { id, workspace } = await rig.create();
  await rig.sandbox(workspace.id, '/stop', '{}');
  let lost = false;

  rig.setIntercept(async ({ path }, forward) => {
    if (lost || !path.endsWith('/resume')) return undefined;
    lost = true;
    await forward();

    return new Response('connection lost after the resume', { status: 503 });
  });

  await rig.run(id, 'wake up', rig.bash('echo awake'));
  assert.ok(lost);
  assert.equal(rig.lastOutput(), 'awake\n');
});

const inspectOf = (id: string) => (request: SandboxRequest) =>
  request.method === 'GET' && request.path === `/workspaces/${id}`;

const resumeOf = (id: string) => (request: SandboxRequest) =>
  request.method === 'POST' && request.path === `/workspaces/${id}/resume`;

test('a slow look that saw the sandbox asleep does not undo a wake since', async () => {
  await using rig = await lifecycleRig();
  const { id, workspace } = await rig.create();
  await rig.sandbox(workspace.id, '/stop', '{}');
  // A restarted server has no cached state, so the read below goes to the provider.
  await rig.restart();

  const inspect = hold('answer', inspectOf(workspace.id));
  rig.setIntercept(inspect.intercept);

  try {
    const reading = rig.session(id);
    await inspect.held();
    await rig.run(id, 'wake up', rig.bash('true'));
    inspect.release();
    await reading;
    assert.equal(readWorkspace(rig.services().db, workspace.id)?.state, 'running');
    assert.equal((await rig.session(id)).workspace.state, 'running');
  } finally {
    inspect.release();
  }
});

test('a message the delete sweep overtakes never resumes the claimed sandbox', async () => {
  // The production delete limit: the sweep comes only when the test makes the sandbox idle past it.
  await using rig = await lifecycleRig();

  const first = await rig.create();
  const id = first.workspace.id;
  await rig.sandbox(id, '/stop', '{}');

  // A message looks at the sandbox and reads `stopped`, slowly. The sweep claims the sandbox meanwhile, and its delete is slow too.
  const inspect = hold('answer', inspectOf(id));
  const deletion = hold('request', ({ method, path }) => method === 'DELETE' && path === `/workspaces/${id}`);
  rig.setIntercept(
    async (request, forward) =>
      (await inspect.intercept(request, forward)) ?? (await deletion.intercept(request, forward)),
  );

  try {
    const waking = rig.send(first.id, 'wake up');
    await inspect.held();

    // Only while the read is held does the sandbox fall idle past the delete limit, so the sweep always overtakes it.
    const swept = rig.expire(id);
    await deletion.held();
    inspect.release();

    // The message gets a new sandbox, and the claimed one is never resumed. Only the claimed one is checked: the new
    // sandbox's first keep-alive tick resumes it whenever the run is still going, which load decides.
    await rig.accepted(await waking);
    assert.deepEqual(rig.log.filter(resumeOf(id)), [], 'no resume reached the claimed sandbox');
    assert.equal(await rig.boxState(id), 'stopped', 'the claimed sandbox stays stopped until its delete ends');
    assert.equal(rig.creates().length, 2);
    assert.notEqual((await rig.session(first.id)).workspace.id, id);
    deletion.release();
    await swept;
    assert.equal(await rig.boxState(id), 'deleted');
  } finally {
    inspect.release();
    deletion.release();
  }
});
