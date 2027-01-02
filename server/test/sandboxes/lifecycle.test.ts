import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { branchSuffix } from '../../src/git/repos.ts';
import { sandboxTtls } from '../../src/sandboxes/settings.ts';
import { changeWorkspace, readWorkspace } from '../../src/sandboxes/store.ts';
import { baseRepo } from '../support/fakes.ts';
import { commandStarted, hold, lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model, refusal, waitFor } from '../support/rig.ts';
import { commandProgress, sandboxFile } from '../support/sandbox-reader.ts';
import { DockerTtl } from '../support/sandbox-tools.ts';

const KEEPALIVE = {
  KEEPALIVE_INTERVAL_SECONDS: '1',
  SANDBOX_STATE_CACHE_MS: '200',
  COMMAND_RECONCILE_MS: '500',
};

const { active: ACTIVE_TTL, idle: IDLE_TTL } = sandboxTtls(
  {
    KEEPALIVE_INTERVAL_SECONDS: Number(KEEPALIVE.KEEPALIVE_INTERVAL_SECONDS),
    BOAT_IDLE_MINUTES: 15,
  },
  'docker',
);

/** The same with the server's own interval. */
const { active: LONG_TTL } = sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS: 120, BOAT_IDLE_MINUTES: 15 }, 'docker');

/** Every time that a sandbox was given to stay awake, in seconds. */
const deadlines = (rig: Rig, workspaceId: string) =>
  rig
    .requests('POST', new RegExp(`/${workspaceId}/ttl$`))
    .map(({ body }) => DockerTtl.parse(JSON.parse(body)).ttlSeconds);

const NOTICE = 'Your previous sandbox was deleted after a long period of inactivity';

const occurrences = (text: string, part: string) => text.split(part).length - 1;

test('keep-alive renews while a run is active, then sets the deadline of an idle sandbox once when it ends', async () => {
  await using rig = await lifecycleRig(KEEPALIVE);

  const session = await rig.create();
  const id = session.workspace.id;

  // The double pauses a sandbox at its deadline. Only the run's renewals keep this one going past 2 s.
  await rig.sandbox(id, '/ttl', JSON.stringify({ ttlSeconds: 2 }));
  let failed = false;

  rig.setIntercept(({ path, body }) => {
    if (!path.endsWith('/ttl') || !body.includes(`"ttlSeconds":${IDLE_TTL}`) || failed) return undefined;
    failed = true;

    return new Response('boom', { status: 503 });
  });

  const run = rig.run(session.id, 'run', rig.bash('sleep 4; printf alive'));
  await waitFor(() => deadlines(rig, id).includes(ACTIVE_TTL), Boolean);
  assert.equal((await rig.session(session.id)).workspace.sleepsAt, undefined, 'work pushes it out, so none is told');
  await run;
  assert.match(rig.lastOutput(), /alive/);

  // The final renewal fails once and is retried by the same job. Wait until its answer has set the deadline too:
  // a request is logged before the server has heard back from the provider.
  const { workspace, left } = await waitFor(async () => {
    const { workspace } = await rig.session(session.id);
    // oxlint-disable-next-line tests/no-wall-clock -- checks live server sleepsAt deadline against current time
    const left = Date.parse(workspace.sleepsAt ?? '') - Date.now();
    const idle = deadlines(rig, id).filter((ttl) => ttl === IDLE_TTL).length;

    return idle >= 2 && Math.abs(left - IDLE_TTL * 1000) < 5000 ? { workspace, left } : undefined;
  });
  const list = deadlines(rig, id);
  const during = list.slice(0, -2);
  assert.ok(during.length >= 3 && during.every((ttl) => ttl === ACTIVE_TTL), 'renewed every second while active');
  assert.deepEqual(list.slice(-2), [IDLE_TTL, IDLE_TTL]);
  assert.ok(Math.abs(left - IDLE_TTL * 1000) < 5000, `it tells when it falls asleep: in ${left} ms`);
  assert.ok(workspace.sleepsAt);

  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming keep-alive job stops once idle deadline is set
  await setTimeout(1500);
  assert.equal(deadlines(rig, id).length, list.length, 'the job stops once the deadline is set');
  assert.deepEqual(rig.requests('POST', /\/resume$/), [], 'and no renewal is a wake');
});

test('who follows a chat hears when its sandbox falls asleep as soon as that is set', async () => {
  // No look at the sandbox in between may tell of it instead.
  await using rig = await lifecycleRig({ ...KEEPALIVE, LIVE_CHECK_MS: '60000' });
  const { id } = await rig.create();
  const last = hold('request', ({ path, body }) => path.endsWith('/ttl') && body.includes(`"ttlSeconds":${IDLE_TTL}`));
  rig.setIntercept(last.intercept);
  await rig.run(id, 'go', rig.bash('true'));
  await last.held();
  const stream = await rig.events(id);
  const { state: before } = await stream.read();
  last.release();

  // Until now it was what the run had set.
  const { session } = await stream.until(
    ({ session: { workspace } }) => workspace.sleepsAt !== before.session.workspace.sleepsAt,
  );
  // oxlint-disable-next-line tests/no-wall-clock -- checks live server sleepsAt deadline against current time
  const left = Date.parse(session.workspace.sleepsAt ?? '') - Date.now();
  assert.ok(Math.abs(left - IDLE_TTL * 1000) < 5000, `in ${left} ms`);
  stream.close();
});

test('a deadline goes by what every chat in the sandbox does as it is set, and work that begins meanwhile comes last', async () => {
  await using rig = await lifecycleRig();
  const { id, workspace } = await rig.create();
  const { workspaces } = rig.services();
  const isWorking = (awake: boolean) => rig.store(id).setAwake(awake);
  const last = () => deadlines(rig, workspace.id).at(-1);
  const tick = (active: boolean) =>
    workspaces.keepAlive(id, workspace.id, active, () => true, AbortSignal.timeout(5000));

  await workspaces.whileActive(id, workspace.id, async () => isWorking(true), false);
  assert.equal(last(), LONG_TTL, 'the work began while something else was done in the sandbox');
  // As when a subagent ends that shares it.
  await tick(false);
  assert.equal(last(), LONG_TTL);
  // The app reads its files: until this time our own server never puts it to sleep for another chat.
  await workspaces.whileActive(id, workspace.id, async () => undefined);
  assert.equal(last(), LONG_TTL);

  // The answer to an older renewal takes long, and work begins.
  isWorking(false);
  const slow = hold('request', ({ path }) => path.endsWith('/ttl'));
  const set: string[] = [];
  rig.setIntercept(async (request, forward) => {
    const answer = (await slow.intercept(request, forward)) ?? (await forward());
    if (request.path.endsWith('/ttl')) set.push(request.body);

    return answer;
  });
  const ends = tick(false);
  await slow.held();
  isWorking(true);
  const begins = tick(true);
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming queued renewal cannot pass held older renewal
  await setTimeout(100);
  slow.release();
  await Promise.all([ends, begins]);
  assert.deepEqual(
    set,
    [IDLE_TTL, LONG_TTL].map((ttlSeconds) => JSON.stringify({ ttlSeconds })),
  );
});

test('a sandbox paused mid-run keeps its command, which the run resumes; a paused idle sandbox shows stopped and the next tool call resumes it', async () => {
  // Waking takes the double 1.5 seconds, which the deadline of three intervals must outlast.
  await using rig = await lifecycleRig({ ...KEEPALIVE, KEEPALIVE_INTERVAL_SECONDS: '2' });

  const session = await rig.create();
  const id = session.workspace.id;
  await rig.accepted(await rig.send(session.id, 'go', undefined, rig.bash('printf started; sleep 3; printf survived')));
  // The command runs before the sandbox stops under it.
  await commandStarted(rig);
  const before = rig.requests('POST', /\/resume$/).length;
  await rig.sandbox(id, '/stop', '{}');

  const done = await rig.settled(session.id);
  assert.equal(done.run.kind, 'completed');
  const result = rig.lastResult();
  assert.equal(result?.isError, false);
  assert.match(result?.output ?? '', /started[\s\S]*survived/, 'the command continued where it paused');
  assert.ok(rig.requests('POST', /\/resume$/).length > before, 'the active run resumed the sandbox');

  // Once the keep-alive has seen the run end, nothing resumes the sandbox until the next tool call.
  await waitFor(
    async () => rig.requests('POST', /\/ttl$/).length,
    (count) => count >= 1,
  );
  await rig.sandbox(id, '/stop', '{}');

  // Reads cache the sandbox's state for 200 ms here (SANDBOX_STATE_CACHE_MS), so a silent pause shows after that.
  await waitFor(
    () => rig.session(session.id),
    (s) => s.workspace.state === 'stopped',
  );
  const resumed = rig.requests('POST', /\/resume$/).length;

  // Hold the resume, so the sandbox stays starting for as long as the test looks.
  const resume = hold('request', ({ method, path }) => method === 'POST' && path.endsWith('/resume'));
  rig.setIntercept(resume.intercept);
  const pending = rig.send(session.id, 'again', undefined, rig.bash('printf resumed'));

  // The resuming sandbox is reported as starting.
  try {
    await waitFor(
      () => rig.session(session.id),
      (s) => s.workspace.state === 'starting',
    );
  } finally {
    resume.release();
  }

  await rig.accepted(await pending);
  await waitFor(
    () => rig.session(session.id),
    (s) => s.run.kind === 'completed',
  );
  assert.match(rig.lastOutput(), /resumed/);
  assert.equal((await rig.session(session.id)).workspace.state, 'running');
  assert.ok(rig.requests('POST', /\/resume$/).length > resumed);
  assert.ok(
    rig.bodies.every((body) => !body.includes(NOTICE)),
    'an ordinary resume carries no notice',
  );
});

test('a deleted sandbox is replaced once, the model gets one notice that clients never see, and retries do not provision twice', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const oldId = session.workspace.id;
  const url = 'https://github.com/octo/one';
  rig.store(session.id).saveRepos(baseRepo(url, 'one'));

  await rig.expire(oldId);
  assert.equal(await rig.boxState(oldId), 'deleted');
  assert.equal((await rig.session(session.id)).workspace.state, 'deleted');

  const operationId = crypto.randomUUID();

  const [one, two] = await Promise.all([
    rig.send(session.id, 'continue', operationId),
    rig.send(session.id, 'continue', operationId),
  ]);

  const receipt = await rig.accepted(one);
  assert.deepEqual(await rig.accepted(two), receipt);
  await waitFor(
    () => rig.session(session.id),
    (s) => s.run.kind === 'completed',
  );

  const replaced = await rig.session(session.id);
  assert.notEqual(replaced.workspace.id, oldId);
  assert.equal(replaced.workspace.state, 'running');
  assert.equal(await rig.boxState(replaced.workspace.id), 'running');
  assert.equal(rig.creates().length, 2, 'one creation and one replacement');

  const carrying = rig.bodies.filter((body) => body.includes(NOTICE));
  assert.equal(carrying.length, 1);
  assert.equal(occurrences(carrying[0] ?? '', NOTICE), 1);
  const branches = `${url} at one, session branches cloud-swe/*-${branchSuffix(session.id)}`;
  assert.ok(carrying[0]?.includes(branches), 'the notice says where pushed work is');

  for (const text of [JSON.stringify(await rig.snapshot(session.id)), JSON.stringify(await rig.history(session.id))]) {
    assert.ok(!text.includes(NOTICE), 'the notice never reaches a client view');
  }

  const entries = (await rig.history(session.id)).entries;
  // The base repository's, which this chat got late, and the one of the new sandbox.
  assert.equal(entries.filter((e) => e.kind === 'notice').length, 2);
  const users = entries.flatMap((e) => (e.kind === 'message' && e.role === 'user' ? [e.content] : []));
  assert.deepEqual(users, [[{ kind: 'text', text: 'continue' }]], 'the user message is exactly what was sent');

  // A retry of the admitted message is a receipt lookup, and ordinary follow-ups carry no second notice.
  const bodies = rig.bodies.length;
  assert.deepEqual(await rig.accepted(await rig.send(session.id, 'continue', operationId)), receipt);
  assert.equal(rig.bodies.length, bodies);
  await rig.accepted(await rig.send(session.id, 'and more'));
  await waitFor(
    () => rig.session(session.id),
    (s) => s.run.kind === 'completed' && rig.bodies.length > bodies,
  );
  assert.equal(rig.creates().length, 2);
  assert.equal((await rig.history(session.id)).entries.filter((e) => e.kind === 'notice').length, 2);
});

for (const how of ['was deleted', 'is being deleted'])
  test(`a replacement that ${how} before the chat got it is replaced as well`, async () => {
    await using rig = await lifecycleRig();
    const { db } = rig.services();
    const { id, workspace } = await rig.create();
    await rig.expire(workspace.id);

    // The replacement is made and gets its row, and the look before the chat gets it finds it asleep.
    let isLate = false;
    rig.setIntercept(({ method, path }) => {
      const [, , of = ''] = path.split('/');

      if (isLate || method !== 'GET' || of === workspace.id || !readWorkspace(db, of)) return undefined;
      isLate = true;

      return Response.json({ state: 'stopped' });
    });
    assert.equal((await refusal(await rig.send(id, 'go'))).code, 'sandbox_not_ready');
    assert.equal(rig.creates().length, 2);
    const lost = rig.creates()[1]?.path.split('/')[2] ?? '';
    assert.equal(readWorkspace(db, lost)?.state, 'running');
    if (how === 'was deleted') await rig.sandbox(lost, '', undefined, 'DELETE');
    // The sweep has claimed it, and the provider still has it.
    else changeWorkspace(db, lost, (entry) => ({ ...entry, state: 'deleting' }));

    await rig.run(id, 'again', rig.bash('echo here > made'));
    const { workspace: now } = await rig.session(id);
    assert.equal(rig.creates().length, 3);
    assert.notEqual(now.id, lost);
    assert.equal(await sandboxFile(now.id, 'made'), 'here\n');
  });

test('an orphaned command is stopped by the reconcile job after a restart, with no client request', async () => {
  await using rig = await lifecycleRig({
    COMMAND_STOP_MS: '1500',
    COMMAND_SILENCE_MS: '2500',
    COMMAND_RECONCILE_MS: '500',
  });

  const session = await rig.create();
  let restarted = false;

  // Every stop marker fails until the old server is gone, so only the restarted server can stop the command.
  rig.setIntercept(({ path, body }) =>
    !restarted && path.endsWith('/file') && body.includes('.cancel')
      ? new Response('sandbox unreachable', { status: 503 })
      : undefined,
  );

  // Never ends on its own, so only a stop can end it.
  const started = await rig.accepted(
    await rig.send(session.id, 'go', undefined, rig.bash('printf started; sleep infinity')),
  );

  // The command runs in the sandbox before it is cancelled.
  const identity = await commandStarted(rig);

  const cancelled = await rig.cancel(session.id, started.runId);

  assert.equal(cancelled.status, 503, 'the stop marker could not be written, so the command is orphaned');

  await rig.restart(async () => {
    restarted = true;
  });

  const final = await waitFor(
    () => commandProgress(identity),
    (value) => value?.kind === 'exited',
  );

  assert.equal(final?.kind === 'exited' ? final.termination : final?.kind, 'cancelled');
});

test('a message for a running sandbox never shows it as starting while the server checks it', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();

  // The message's admission asks the provider whether the sandbox runs; hold that answer.
  const check = hold('request', ({ method, path }) => method === 'GET' && /^\/workspaces\/[^/]+$/.test(path));
  rig.setIntercept(check.intercept);
  const sending = rig.send(session.id, 'go');
  await check.held();
  const during = (await rig.session(session.id)).workspace.state;
  check.release();
  await rig.accepted(await sending);
  await rig.settled(session.id);

  // The sandbox is up while the first clone runs in it, so a message that arrives must not show it as `starting`.
  assert.equal(during, 'running');
});

test('a tool call during a run resumes a sandbox the server has seen stopped, instead of failing', async () => {
  await using rig = await lifecycleRig({ SANDBOX_STATE_CACHE_MS: '200' });

  const session = await rig.create();
  let calls = 0;

  rig.setAnswer(async () => {
    calls++;

    if (calls === 1) return modelAnswer(model.id, [rig.bash('printf one')]);

    if (calls === 2) {
      // Paused between keep-alive ticks, and seen by a read before the next tool call.
      await rig.sandbox(session.workspace.id, '/stop', '{}');
      await waitFor(
        () => rig.session(session.id),
        (s) => s.workspace.state === 'stopped',
      );

      return modelAnswer(model.id, [rig.bash('printf two')]);
    }

    return modelAnswer(model.id);
  });

  await rig.run(session.id, 'go');
  const result = rig.lastResult();
  assert.equal(result?.isError, false);
  assert.match(result?.output ?? '', /two/);
  assert.equal(await rig.boxState(session.workspace.id), 'running');
});
