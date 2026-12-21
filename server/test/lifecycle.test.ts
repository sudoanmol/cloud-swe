/**
 * Path: server/test/lifecycle.test.ts
 * Used by: bun run test.
 * Purpose: The sandbox lifecycle end to end: keep-alive, stop, resume and replacement. The cap is in sandbox-cap.test.ts and the delete sweep in sandbox-sweep.test.ts.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { NOTICE_KIND } from '../src/sessions/notice.ts';
import { workspaceSettings } from '../src/workspaces/settings.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { commandIdentity, commandProgress, model, waitFor } from './rig.ts';
import { DockerTtl } from './sandbox-tools.ts';

const KEEPALIVE = {
  KEEPALIVE_INTERVAL_SECONDS: '1',
  SANDBOX_STATE_CACHE_MS: '200',
  COMMAND_RECONCILE_MS: '500',
};

const IDLE_TTL = workspaceSettings(KEEPALIVE).idleTtlSeconds;

const NOTICE = 'Your previous sandbox was deleted after a long period of inactivity';

const occurrences = (text: string, part: string) => text.split(part).length - 1;

test(
  'keep-alive renews while a run is active, then shortens the deadline once when it ends so the sandbox stops',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig(KEEPALIVE);

    try {
      const session = await rig.create();
      const id = session.workspace.id;

      // The double pauses a sandbox at its deadline, as E2B does. Only the run's resumes keep this one going past 2 s.
      await rig.sandbox(id, '/ttl', JSON.stringify({ ttlSeconds: 2 }));
      let failed = false;

      rig.setIntercept(({ path, body }) => {
        if (!path.endsWith('/ttl') || !body.includes(`"ttlSeconds":${IDLE_TTL}`) || failed) return undefined;
        failed = true;

        return new Response('boom', { status: 503 });
      });

      await rig.accepted(await rig.send(session.id, 'run', undefined, rig.bash('sleep 4; printf alive')));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      assert.match(toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '', /alive/);

      const ttls = async (route: RegExp) =>
        rig.requests('POST', route).map(({ body }) => DockerTtl.parse(JSON.parse(body)).ttlSeconds);

      const resumes = await ttls(/\/resume$/);
      assert.ok(
        resumes.length >= 3 && resumes.every((ttl) => ttl === workspaceSettings(KEEPALIVE).ttlSeconds),
        'resumed every second while active',
      );

      // The final renewal fails once and is retried by the same job.
      await waitFor(
        () => ttls(/\/ttl$/),
        (list) => list.filter((ttl) => ttl === IDLE_TTL).length >= 2,
      );
      const list = await ttls(/\/ttl$/);
      assert.deepEqual(list.slice(-2), [IDLE_TTL, IDLE_TTL]);

      // A quiet period: the keep-alive job must not renew again.
      await setTimeout(1500);
      assert.equal((await ttls(/\/ttl$/)).length, list.length, 'the job stops once the deadline is set');
      assert.equal((await ttls(/\/resume$/)).length, resumes.length, 'and resumes nothing after the run');
      assert.equal(
        await waitFor(
          () => rig.boxState(id),
          (state) => state === 'stopped',
        ),
        'stopped',
        'idle stops it',
      );
    } finally {
      await rig.close();
    }
  },
);

test(
  'a sandbox paused mid-run keeps its command, which the run resumes; a paused idle sandbox shows stopped and the next message resumes it',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig(KEEPALIVE);

    try {
      const session = await rig.create();
      const id = session.workspace.id;
      await rig.accepted(
        await rig.send(session.id, 'go', undefined, rig.bash('printf started; sleep 3; printf survived')),
      );
      const dispatched = await waitFor(async () => rig.requests('POST', /\/commands$/)[0]);
      // The command runs before the sandbox stops under it.
      await waitFor(
        () => commandProgress(commandIdentity(dispatched.body)),
        (progress) => progress?.output.includes('started') === true,
      );
      const before = rig.requests('POST', /\/resume$/).length;
      await rig.sandbox(id, '/stop', '{}');

      const done = await rig.settled(session.id);
      assert.equal(done.run.kind, 'completed');
      const result = toolResults(rig.bodies.at(-1) ?? '').at(-1);
      assert.equal(result?.isError, false);
      assert.match(result?.output ?? '', /started[\s\S]*survived/, 'the command continued where it paused');
      assert.ok(rig.requests('POST', /\/resume$/).length > before, 'the active run resumed the sandbox');

      // Once the keep-alive has seen the run end, nothing resumes the sandbox until the next message.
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
      const { promise: resumeHeld, resolve: releaseResume } = Promise.withResolvers<void>();

      rig.setIntercept(async ({ method, path }) => {
        if (method === 'POST' && path.endsWith('/resume')) await resumeHeld;

        return undefined;
      });

      const pending = rig.send(session.id, 'again', undefined, rig.bash('printf resumed'));

      // The resuming sandbox is reported as starting.
      try {
        await waitFor(
          () => rig.session(session.id),
          (s) => s.workspace.state === 'starting',
        );
      } finally {
        releaseResume();
      }

      await rig.accepted(await pending);
      await waitFor(
        () => rig.session(session.id),
        (s) => s.run.kind === 'completed',
      );
      assert.match(toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '', /resumed/);
      assert.equal((await rig.session(session.id)).workspace.state, 'running');
      assert.ok(rig.requests('POST', /\/resume$/).length > resumed);
      assert.ok(
        rig.bodies.every((body) => !body.includes(NOTICE)),
        'an ordinary resume carries no notice',
      );
    } finally {
      await rig.close();
    }
  },
);

test(
  'a deleted sandbox is replaced once, the model gets one notice that clients never see, and retries do not provision twice',
  { timeout: 90_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000579' });

    try {
      const session = await rig.create();
      const oldId = session.workspace.id;

      // The catalog's alarm deletes a sandbox that saw no activity for the configured time.
      await waitFor(
        () => rig.boxState(oldId),
        (state) => state === 'deleted',
      );
      await waitFor(
        () => rig.session(session.id),
        (s) => s.workspace.state === 'deleted',
      );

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
      assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 2, 'one creation and one replacement');

      const carrying = rig.bodies.filter((body) => body.includes(NOTICE));
      assert.equal(carrying.length, 1);
      assert.equal(occurrences(carrying[0] ?? '', NOTICE), 1);

      for (const text of [
        JSON.stringify(await rig.snapshot(session.id)),
        JSON.stringify(await rig.history(session.id)),
      ]) {
        assert.ok(!text.includes(NOTICE), 'the notice never reaches a client view');
      }

      const entries = (await rig.history(session.id)).entries;
      assert.equal(entries.filter((e) => e.kind === 'native' && e.nativeKind === NOTICE_KIND).length, 1);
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
      assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 2);
      assert.equal(
        (await rig.history(session.id)).entries.filter((e) => e.kind === 'native' && e.nativeKind === NOTICE_KIND)
          .length,
        1,
      );
    } finally {
      await rig.close();
    }
  },
);

test(
  'an orphaned command is stopped by the reconcile job after a Worker restart, with no client request',
  { timeout: 90_000 },
  async () => {
    const reconcileMs = 5_000;

    const rig = await lifecycleRig({
      // The production interval, which leaves a wide gap between ticks for the restart to land in.
      COMMAND_RECONCILE_MS: String(reconcileMs),
      COMMAND_STOP_MS: '1500',
      COMMAND_SILENCE_MS: '2500',
    });

    try {
      const session = await rig.create();
      let restarted = false;

      // Every stop marker fails until the old Worker is gone, so only the restarted Worker can stop the command.
      rig.setIntercept(({ path, body }) =>
        !restarted && path.endsWith('/file') && body.includes('.cancel')
          ? new Response('sandbox unreachable', { status: 503 })
          : undefined,
      );

      // Never ends on its own, so only a stop can end it.
      const started = await rig.accepted(
        await rig.send(session.id, 'go', undefined, rig.bash('printf started; sleep infinity')),
      );

      const dispatched = await waitFor(async () => rig.requests('POST', /\/commands$/)[0]);
      const identity = commandIdentity(dispatched.body);

      // The command runs in the sandbox before it is cancelled.
      await waitFor(
        () => commandProgress(identity),
        (progress) => progress?.output.includes('started') === true,
      );

      const cancelled = await rig.api(`/v1/sessions/${session.id}/conversations/1/cancel`, {
        operationId: crypto.randomUUID(),
        runId: started.runId,
      });

      assert.equal(cancelled.status, 503, 'the stop marker could not be written, so the command is orphaned');

      // A restart that cuts a job's tick short leaves the Thread asleep until agents' 30 s deadman alarm. So it lands
      // between ticks: the Thread's alarm then names the next tick, here at least 2 s away, and during a tick the deadman.
      await waitFor(
        async () => ((await rig.nextAlarm(session.id)) ?? 0) - Date.now(),
        (wait) => wait >= 2_000 && wait <= reconcileMs,
      );

      await rig.restart(async () => {
        restarted = true;
      });

      const final = await waitFor(
        () => commandProgress(identity),
        (value) => value?.kind === 'exited',
      );

      assert.equal(final?.kind === 'exited' ? final.termination : final?.kind, 'cancelled');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a message for a running sandbox never shows it as starting while the Catalog checks it',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();

      // The message's admission asks the provider whether the sandbox runs; hold that answer.
      let asked = false;
      const { promise: held, resolve: release } = Promise.withResolvers<void>();

      rig.setIntercept(async ({ method, path }) => {
        if (method !== 'GET' || !/^\/workspaces\/[^/]+$/.test(path) || asked) return undefined;
        asked = true;
        await held;

        return undefined;
      });

      const sending = rig.send(session.id, 'go');
      await waitFor(() => asked || undefined);

      const during = (await rig.session(session.id)).workspace.state;
      release();
      await rig.accepted(await sending);
      await rig.settled(session.id);

      // A Git or network token is refused with 503 for a sandbox that is `starting`, so a call in flight (the initial
      // clone, a background command's fetch) must not see that state just because a message arrived.
      assert.equal(during, 'running');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a tool call during a run resumes a sandbox the Catalog has seen stopped, instead of failing',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_STATE_CACHE_MS: '200' });

    try {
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

      await rig.accepted(await rig.send(session.id, 'go'));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      const result = toolResults(rig.bodies.at(-1) ?? '').at(-1);
      assert.equal(result?.isError, false);
      assert.match(result?.output ?? '', /two/);
      assert.equal(await rig.boxState(session.workspace.id), 'running');
    } finally {
      await rig.close();
    }
  },
);
