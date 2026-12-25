import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ApiError, CreateSessionResponse } from '@cloud-swe/protocol';

import { commandStarted, hold, lifecycleRig, type SandboxRequest } from '../support/lifecycle-rig.ts';
import { refusal, waitFor } from '../support/rig.ts';

const LIMIT_REACHED = { status: 409, code: 'sandbox_limit_reached' };
/** What the agent reads when a tool can't wake the sandbox because the cap is full. */
const LIMIT_TOLD = /the sandbox limit is reached/;

test('MAX_SANDBOXES counts running sandboxes only; creation fails fast and a resume waits for a slot', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

  const firstOperation = crypto.randomUUID();
  const first = CreateSessionResponse.parse(await (await rig.createResponse(firstOperation)).json()).session;
  await rig.services().workspaces.idle();
  const second = await rig.create();

  const before = rig.log.length;
  const rejected = await rig.createResponse();
  assert.equal(rejected.status, 409);

  const error = ApiError.parse(await rejected.json()).error;
  assert.equal(error.code, 'sandbox_limit_reached');
  assert.equal(
    error.message,
    "You've reached your limit of 2 running sandboxes. Wait for one to stop, then try again.",
  );
  assert.deepEqual(
    rig.log.slice(before).filter(({ method }) => method !== 'GET'),
    [],
    'nothing is created or changed on rejection; only state reads happen',
  );

  const replay = await rig.createResponse(firstOperation);
  assert.equal(replay.status, 200, 'an admitted operation still returns its session at the cap');
  assert.equal(CreateSessionResponse.parse(await replay.json()).session.id, first.id);

  // Stopped sandboxes never block a new session, even though the catalog last saw them running.
  await rig.sandbox(first.workspace.id, '/stop', '{}');
  await rig.create();
  assert.equal(rig.creates().length, 3);

  await rig.run(first.id, 'wake up', rig.bash('true'));
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(rig.lastOutput(), LIMIT_TOLD);
  assert.equal(rig.requests('POST', /\/resume$/).length, 0, 'no resume was attempted');
  assert.equal((await rig.session(first.id)).workspace.state, 'stopped');

  await rig.sandbox(second.workspace.id, '/stop', '{}');
  await rig.run(first.id, 'wake up', rig.bash('true'));
  const resumes = rig.requests('POST', /\/resume$/);
  assert.ok(resumes.length >= 1, 'the stopped sandbox was resumed');
  assert.ok(
    resumes.every(({ path }) => path === `/workspaces/${first.workspace.id}/resume`),
    'only the target sandbox was resumed',
  );
  assert.equal(await rig.boxState(first.workspace.id), 'running');
  assert.equal((await rig.session(first.id)).workspace.state, 'running');
});

test('creations that arrive together never go over MAX_SANDBOXES', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

  const { promise: gate, resolve: release } = Promise.withResolvers<void>();

  // No sandbox is made until every creation has its answer, so the refusal counts the ones still in flight.
  rig.setIntercept(async ({ method, path }, forward) => {
    if (method !== 'PUT' || !/^\/workspaces\/[^/]+$/.test(path)) return undefined;
    await gate;

    return forward();
  });

  const responses = await Promise.all([rig.createResponse(), rig.createResponse(), rig.createResponse()]);
  release();

  assert.deepEqual(responses.map(({ status }) => status).toSorted(), [201, 201, 409]);
  const refused = responses.find(({ status }) => status === 409);
  assert.ok(refused);
  assert.deepEqual(await refusal(refused), LIMIT_REACHED);
  await rig.services().workspaces.idle();
  assert.equal(rig.creates().length, 2, 'the refused creation made no sandbox');
});

test('a sandbox being resumed keeps its slot while it is still starting, and ends the resume running', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

  const a = await rig.create();
  await rig.create();
  await rig.sandbox(a.workspace.id, '/stop', '{}');
  let holdResume = false;

  // Once the resume is sent, the sandbox reads `starting` until the test lets it finish.
  rig.setIntercept(({ method, path }) => {
    if (method === 'POST' && path === `/workspaces/${a.workspace.id}/resume`) holdResume = true;

    return holdResume && method === 'GET' && path === `/workspaces/${a.workspace.id}`
      ? Response.json({ state: 'starting' })
      : undefined;
  });

  await rig.accepted(await rig.send(a.id, 'wake up', undefined, rig.bash('true')));
  await waitFor(
    async () => rig.requests('POST', /\/resume$/).length,
    (count) => count >= 1,
  );

  const during = await rig.createResponse();
  assert.deepEqual(await refusal(during), LIMIT_REACHED, 'the resuming sandbox still counts');

  holdResume = false;
  await rig.settled(a.id);
  assert.equal((await rig.session(a.id)).workspace.state, 'running');
  const after = await rig.createResponse();
  assert.equal(after.status, 409, 'and it is stored as running once the resume is done');
});

test('a refused create frees its slot at once, while one that may have made a sandbox keeps holding it', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

  let answer = 503;

  rig.setIntercept(({ method, path }) =>
    method === 'PUT' && /^\/workspaces\/[^/]+$/.test(path) ? new Response('no', { status: answer }) : undefined,
  );

  // A server error may follow a create that went through, so the slot stays reserved.
  assert.equal((await rig.create()).workspace.state, 'unreachable');

  // A 4xx proves nothing was created, so the slot is released.
  answer = 400;
  const refused = await rig.create();
  assert.equal(refused.workspace.state, 'unreachable');

  rig.setIntercept(() => undefined);
  await rig.create();
  const full = await rig.createResponse();
  assert.deepEqual(
    await refusal(full),
    LIMIT_REACHED,
    'the unclear attempt still holds one slot, the new session the other',
  );

  // The chat whose sandbox was refused has to win a slot again, like a new one.
  assert.deepEqual(await refusal(await rig.send(refused.id, 'try again')), LIMIT_REACHED);
});

test('a resume whose answer is lost keeps counting its sandbox toward the cap', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1', SANDBOX_STATE_CACHE_MS: '200' });

  const first = await rig.create();
  await rig.sandbox(first.workspace.id, '/stop', '{}');
  await waitFor(
    () => rig.session(first.id),
    (s) => s.workspace.state === 'stopped',
  );

  let lost = false;

  rig.setIntercept(async ({ path }, forward) => {
    if (lost || !path.endsWith('/resume')) return undefined;
    lost = true;
    await forward();

    return new Response('connection lost after the resume', { status: 503 });
  });

  await rig.run(first.id, 'wake up', rig.bash('true'));
  assert.equal(rig.lastResult()?.isError, false, 'it asks again');
  assert.ok(lost);
  await waitFor(
    () => rig.boxState(first.workspace.id),
    (state) => state === 'running',
  );

  const blocked = await rig.createResponse();
  assert.deepEqual(await refusal(blocked), LIMIT_REACHED, 'the resumed sandbox still holds the only slot');
});

// The tests below replay counterexamples of specs/SandboxCap.tla against the real server.

const inspectOf = (id: string) => (request: SandboxRequest) =>
  request.method === 'GET' && request.path === `/workspaces/${id}`;

const resumeOf = (id: string) => (request: SandboxRequest) =>
  request.method === 'POST' && request.path === `/workspaces/${id}/resume`;

test('a sandbox paused mid-run keeps its slot while its keep-alive resume is on the way', async () => {
  await using rig = await lifecycleRig({
    MAX_SANDBOXES: '1',
    KEEPALIVE_INTERVAL_SECONDS: '1',
    SANDBOX_STATE_CACHE_MS: '200',
  });

  const first = await rig.create();
  const id = first.workspace.id;
  await rig.accepted(await rig.send(first.id, 'go', undefined, rig.bash('printf started; sleep 20')));
  // The command runs before the sandbox stops under it.
  await commandStarted(rig);

  // Hold the keep-alive's active resume before stopping the sandbox, so its in-flight resume is already registered
  // when the state read inspects the pause (otherwise a command poll could inspect the pause before keep-alive runs).
  const resume = hold('request', resumeOf(id));
  rig.setIntercept(resume.intercept);

  try {
    await resume.held();
    await rig.sandbox(id, '/stop', '{}');

    // A state read sees the pause. It must not give the slot away under the resume.
    await waitFor(
      () => rig.session(first.id),
      (s) => s.workspace.state === 'stopped',
      40_000,
    );

    const second = await rig.createResponse();
    assert.deepEqual(await refusal(second), LIMIT_REACHED);
  } finally {
    resume.release();
  }

  await waitFor(
    () => rig.boxState(id),
    (state) => state === 'running',
  );
  assert.equal(rig.creates().length, 1, 'no second sandbox was made');
});

test('a keep-alive tick resumes a sandbox that lost its slot only once the cap has room', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1', KEEPALIVE_INTERVAL_SECONDS: '1' });

  const first = await rig.create();
  const id = first.workspace.id;
  const resumes = () => rig.requests('POST', new RegExp(`^/workspaces/${id}/resume$`)).length;
  let answered = 0;

  rig.setIntercept(async ({ method, path }, forward) => {
    const response = await forward();

    if (method === 'POST' && path === `/workspaces/${id}/resume`) answered += 1;

    return response;
  });

  await rig.accepted(await rig.send(first.id, 'go', undefined, rig.bash('sleep 15')));
  await waitFor(() => rig.dispatches()[0]);

  // Act right after a tick, so the command has started and the next tick is a whole interval away. The tick must be
  // answered, not only sent: one still on its way would start the sandbox again after the stop below.
  const ticks = answered;
  await waitFor(
    () => answered,
    (count) => count > ticks,
  );

  // The sandbox pauses mid-run, and a creation at the full cap finds it stopped and takes its slot.
  await rig.sandbox(id, '/stop', '{}');

  // The server may still be recording the tick. It then distrusts the `stopped` it reads and refuses, so ask again.
  const second = await waitFor(async () => {
    const response = await rig.createResponse();

    return response.ok ? CreateSessionResponse.parse(await response.json()).session : undefined;
  });

  await rig.services().workspaces.idle();

  const before = resumes();

  // A quiet period of two ticks: neither may resume the sandbox past the cap.
  await setTimeout(2500);
  assert.equal(resumes(), before, 'no resume was sent while the cap was full');
  assert.equal(await rig.boxState(id), 'stopped');
  assert.equal(await rig.boxState(second.workspace.id), 'running');

  // Once the other sandbox stops, the next tick wins the slot back and the run goes on.
  await rig.sandbox(second.workspace.id, '/stop', '{}');
  await waitFor(
    () => rig.boxState(id),
    (state) => state === 'running',
  );
});

test('a slow inspect never frees the slot of a sandbox resumed since', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

  const first = await rig.create();
  const id = first.workspace.id;
  await rig.sandbox(id, '/stop', '{}');

  // A creation at the full cap inspects the sandbox and reads `stopped`, but the answer is slow.
  const inspect = hold('answer', inspectOf(id));
  rig.setIntercept(inspect.intercept);
  const second = rig.createResponse();
  await inspect.held();

  // Meanwhile a tool resumes the sandbox.
  await rig.run(first.id, 'wake up', rig.bash('true'));
  assert.equal(await rig.boxState(id), 'running');

  inspect.release();
  const refused = await second;
  assert.deepEqual(await refusal(refused), LIMIT_REACHED, 'the old `stopped` did not free the slot');
  assert.equal(rig.creates().length, 1, 'no second sandbox was made');
});

test('a message that read `running` just before the sandbox stopped and lost its slot resumes nothing past the cap', async () => {
  await using rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

  const first = await rig.create();
  const id = first.workspace.id;
  // A restarted server has no cached state, so the state read below goes to the provider.
  await rig.restart();

  // A message looks at the sandbox and reads `running`, but the answer is slow.
  const inspect = hold('answer', inspectOf(id));
  rig.setIntercept(inspect.intercept);
  const sending = rig.send(first.id, 'wake up', undefined, rig.bash('true'));
  await inspect.held();

  // Meanwhile the sandbox stops, a state read sees it, and a creation takes the freed slot.
  await rig.sandbox(id, '/stop', '{}');
  assert.equal((await rig.session(first.id)).workspace.state, 'stopped');
  const second = await rig.create();

  inspect.release();
  await rig.accepted(await sending);
  await rig.settled(first.id);
  assert.match(rig.lastOutput(), LIMIT_TOLD);
  assert.equal(await rig.boxState(id), 'stopped', 'nothing resumed it past the cap');
  assert.equal(await rig.boxState(second.workspace.id), 'running');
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
