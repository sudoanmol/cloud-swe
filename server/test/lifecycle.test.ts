/**
 * Path: server/test/lifecycle.test.ts
 * Used by: pnpm test.
 * Purpose: The sandbox lifecycle end to end: keep-alive, stop, resume, replacement, deletion and the running-sandbox cap.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ApiError, CreateSessionResponse } from '@cloud-swe/protocol';

import { NOTICE_KIND } from '../src/sessions/notice.ts';
import { workspaceSettings } from '../src/workspaces/settings.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { commandIdentity, commandProgress, model, waitFor } from './rig.ts';
import { DockerTtl } from './sandbox-tools.ts';

const KEEPALIVE = { KEEPALIVE_INTERVAL_SECONDS: '1' };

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

      await rig.accepted(await rig.send(session.id, 'run', undefined, rig.bash('sleep 6; printf alive')));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      assert.match(toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '', /alive/);

      const ttls = async (route: RegExp) =>
        rig.requests('POST', route).map(({ body }) => DockerTtl.parse(JSON.parse(body)).ttlSeconds);

      const resumes = await ttls(/\/resume$/);
      assert.ok(
        resumes.length >= 4 && resumes.every((ttl) => ttl === workspaceSettings(KEEPALIVE).ttlSeconds),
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
      await setTimeout(3000);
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
      await waitFor(
        async () => rig.requests('POST', /\/commands$/).length,
        (count) => count >= 1,
      );
      // Let the command start before the sandbox stops under it.
      await setTimeout(600);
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

      // Reads may show a cached state for up to 15 s (FRESH_MS) after a silent pause, so wait past it.
      await waitFor(
        () => rig.session(session.id),
        (s) => s.workspace.state === 'stopped',
      );
      const resumed = rig.requests('POST', /\/resume$/).length;

      const pending = rig.send(session.id, 'again', undefined, rig.bash('printf resumed'));

      // The resuming sandbox is reported as starting.
      await waitFor(
        () => rig.session(session.id),
        (s) => s.workspace.state === 'starting',
      );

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
  'MAX_SANDBOXES counts running sandboxes only; creation fails fast and a resume waits for a slot',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

    try {
      const firstOperation = crypto.randomUUID();
      const first = CreateSessionResponse.parse(await (await rig.createResponse(firstOperation)).json()).session;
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
      assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 3);

      const blocked = await rig.send(first.id, 'wake up');
      assert.equal(blocked.status, 409);
      assert.equal(ApiError.parse(await blocked.json()).error.code, 'sandbox_limit_reached');
      assert.equal(rig.requests('POST', /\/resume$/).length, 0, 'no resume was attempted');
      assert.equal((await rig.session(first.id)).workspace.state, 'stopped');

      await rig.sandbox(second.workspace.id, '/stop', '{}');
      await rig.accepted(await rig.send(first.id, 'wake up'));
      assert.equal(rig.requests('POST', /\/resume$/).length, 1);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a deleted sandbox is replaced once, the model gets one notice that clients never see, and retries do not provision twice',
  { timeout: 90_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0001' });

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
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      let blockStop = true;

      rig.setIntercept(({ path, body }) =>
        blockStop && path.endsWith('/file') && body.includes('.cancel')
          ? new Response('sandbox unreachable', { status: 503 })
          : undefined,
      );

      const started = await rig.accepted(
        await rig.send(session.id, 'go', undefined, rig.bash('printf started; sleep 30; printf must-not-survive')),
      );

      const dispatched = await waitFor(async () => rig.requests('POST', /\/commands$/)[0]);
      const identity = commandIdentity(dispatched.body);

      // Let the command start in the sandbox before cancelling it.
      await setTimeout(500);

      const cancelled = await rig.api(`/v1/sessions/${session.id}/conversations/1/cancel`, {
        operationId: crypto.randomUUID(),
        runId: started.runId,
      });

      assert.equal(cancelled.status, 503, 'the stop marker could not be written, so the command is orphaned');

      blockStop = false;
      await rig.restart();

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

const limitCode = async (response: Response) => ApiError.parse(await response.json()).error.code;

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

test('creations that arrive together never go over MAX_SANDBOXES', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

  try {
    // Each create is held at the provider, so all three are admitted before any sandbox is recorded as running.
    rig.setIntercept(async ({ method, path }, forward) => {
      if (method !== 'PUT' || !/^\/workspaces\/[^/]+$/.test(path)) return undefined;
      // A slow provider create: it keeps every creation in flight together at the cap check.
      await setTimeout(500);

      return forward();
    });

    const responses = await Promise.all([rig.createResponse(), rig.createResponse(), rig.createResponse()]);

    assert.deepEqual(responses.map(({ status }) => status).toSorted(), [201, 201, 409]);
    const refused = responses.find(({ status }) => status === 409);
    assert.ok(refused);
    assert.equal(await limitCode(refused), 'sandbox_limit_reached');
    assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 2, 'the refused creation made no sandbox');
  } finally {
    await rig.close();
  }
});

test(
  'a sandbox being resumed keeps its slot while it is still starting, and ends the resume running',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

    try {
      const a = await rig.create();
      await rig.create();
      await rig.sandbox(a.workspace.id, '/stop', '{}');
      let hold = false;

      // Once the resume is sent, the sandbox reads `starting` until the test lets it finish.
      rig.setIntercept(({ method, path }) => {
        if (method === 'POST' && path === `/workspaces/${a.workspace.id}/resume`) hold = true;

        return hold && method === 'GET' && path === `/workspaces/${a.workspace.id}`
          ? Response.json({
              provider: 'docker',
              id: a.workspace.id,
              state: 'starting',
              root: `/workspace/${a.workspace.id}`,
            })
          : undefined;
      });

      const resuming = rig.send(a.id, 'wake up');
      await waitFor(
        async () => rig.requests('POST', /\/resume$/).length,
        (count) => count >= 1,
      );

      const during = await rig.createResponse();
      assert.equal(during.status, 409, 'the resuming sandbox still counts');
      assert.equal(await limitCode(during), 'sandbox_limit_reached');

      hold = false;
      await rig.accepted(await resuming);
      assert.equal((await rig.session(a.id)).workspace.state, 'running');
      const after = await rig.createResponse();
      assert.equal(after.status, 409, 'and it is stored as running once the resume is done');
    } finally {
      await rig.close();
    }
  },
);

test(
  'the idle sweep decides on each sandbox as it is now, not as it was when the sweep began',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000231' });

    try {
      const a = await rig.create();
      const b = await rig.create();
      await rig.accepted(await rig.send(a.id, 'still here'));

      // Both are idle past the limit when the sweep runs. Its first delete is slow, and the other session wakes up meanwhile.
      let first: string | undefined;

      rig.setIntercept(async ({ method, path }) => {
        if (method !== 'DELETE' || first) return undefined;
        first = /^\/workspaces\/([^/]+)$/.exec(path)?.[1];
        // The slow delete, so the other session wakes up during the sweep.
        await setTimeout(1000);
      });

      const deleting = await waitFor(
        async () => first,
        (id) => id !== undefined,
      );

      const survivor = deleting === a.workspace.id ? b : a;
      await rig.accepted(await rig.send(survivor.id, 'me too'));

      await waitFor(
        () => rig.boxState(deleting ?? ''),
        (state) => state === 'deleted',
      );

      // A quiet period: a late sweep must not delete the survivor.
      await setTimeout(500);
      assert.equal(await rig.boxState(survivor.workspace.id), 'running', 'activity during the sweep saved it');
    } finally {
      await rig.close();
    }
  },
);

test('a sandbox the sweep deleted is not deleted again by a later sweep', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000231' });

  try {
    const a = await rig.create();
    const deletes = (id: string) => rig.requests('DELETE', new RegExp(`^/workspaces/${id}$`)).length;
    await waitFor(
      () => rig.boxState(a.workspace.id),
      (state) => state === 'deleted',
    );

    // A new session schedules the next sweep, which deletes it once it idles too.
    const b = await rig.create();
    await waitFor(
      () => rig.boxState(b.workspace.id),
      (state) => state === 'deleted',
    );
    // A quiet period: no sweep deletes either sandbox twice.
    await setTimeout(1000);
    assert.equal(deletes(a.workspace.id), 1);
    assert.equal(deletes(b.workspace.id), 1);
  } finally {
    await rig.close();
  }
});

const deletePaths = (rig: Awaited<ReturnType<typeof lifecycleRig>>, ids: string[]) =>
  rig.log.filter(({ method, path }) => method === 'DELETE' && ids.some((id) => path === `/workspaces/${id}`));

test(
  "the sweep deletes this Catalog's sandboxes that no entry points to once they reach the idle limit, retrying a failed delete, and nothing else",
  { timeout: 60_000 },
  async () => {
    // Four seconds.
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000463' });

    try {
      const recorded = await rig.create();
      const orphan = await rig.unrecordedBox(rig.catalogId());
      const foreign = await rig.unrecordedBox(crypto.randomUUID());
      const unstamped = await rig.unrecordedBox();
      let failOnce = true;

      rig.setIntercept(({ method, path }) => {
        if (method !== 'DELETE' || path !== `/workspaces/${orphan}` || !failOnce) return undefined;
        failOnce = false;

        return new Response('down', { status: 503 });
      });

      // Activity keeps the recorded sandbox from going idle while the orphan comes of age, though its own box is older.
      await setTimeout(2000);
      await rig.accepted(await rig.send(recorded.id, 'still here'));

      await waitFor(
        () => rig.boxState(orphan),
        (state) => state === 'deleted',
      );
      const recordedId = recorded.workspace.id;
      await waitFor(
        () => rig.boxState(recordedId),
        (state) => state === 'deleted',
      );

      // The orphan's first delete fails while the recorded sandbox, listed and as old, is left alone. The next sweep
      // deletes the recorded one for idleness, then retries the orphan.
      assert.deepEqual(
        deletePaths(rig, [orphan, recordedId]).map(({ path }) => path),
        [`/workspaces/${orphan}`, `/workspaces/${recordedId}`, `/workspaces/${orphan}`],
      );
      assert.equal(await rig.boxState(foreign), 'running', "another Catalog's sandbox is never touched");
      assert.equal(await rig.boxState(unstamped), 'running', 'nor one from before sandboxes carried a Catalog ID');
      assert.deepEqual(deletePaths(rig, [foreign, unstamped]), []);
    } finally {
      await rig.close();
    }
  },
);

test('a failed list deletes no orphan, and the idle delete still runs', { timeout: 60_000 }, async () => {
  // Two seconds.
  const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000231' });

  try {
    rig.setIntercept(({ method, path }) =>
      method === 'GET' && path === '/workspaces' ? new Response('down', { status: 503 }) : undefined,
    );

    const session = await rig.create();
    const orphan = await rig.unrecordedBox(rig.catalogId());

    // The session's sandbox now goes idle after the orphan is old enough to delete.
    await setTimeout(1000);
    await rig.accepted(await rig.send(session.id, 'later'));
    await waitFor(
      () => rig.boxState(session.workspace.id),
      (state) => state === 'deleted',
    );
    // The sweep that deleted it lists after its idle deletes.
    await waitFor(
      () => rig.requests('GET', /^\/workspaces$/).length,
      (count) => count >= 2,
    );

    assert.equal(await rig.boxState(orphan), 'running');
    assert.deepEqual(deletePaths(rig, [orphan]), []);
  } finally {
    await rig.close();
  }
});

test('a sandbox whose create is in flight is not taken for an orphan', { timeout: 60_000 }, async () => {
  // Four seconds.
  const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000463' });

  try {
    const first = await rig.create();
    const lists = () => rig.requests('GET', /^\/workspaces$/).length;

    // The sweep runs four seconds after the first create. Made halfway there, the second sandbox is two seconds old
    // when listed, so a late alarm or a slow delete of the first cannot age it past the limit.
    await setTimeout(2000);

    // The second sandbox exists, but its entry is only written once this answer arrives: after a sweep has listed it.
    rig.setIntercept(async ({ method, path }, forward) => {
      if (method !== 'PUT' || path === `/workspaces/${first.workspace.id}`) return undefined;
      const created = await forward();
      const before = lists();
      await waitFor(lists, (count) => count > before, 4000);

      return created;
    });

    // Creation checks its sandbox is running, so it fails if the sweep took that sandbox for an orphan.
    const second = await rig.create();
    assert.equal(second.workspace.state, 'running');
    assert.deepEqual(deletePaths(rig, [second.workspace.id]), []);
  } finally {
    await rig.close();
  }
});

test(
  'a refused create frees its slot at once, while one that may have made a sandbox keeps holding it',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

    try {
      let answer = 503;

      rig.setIntercept(({ method, path }) =>
        method === 'PUT' && /^\/workspaces\/[^/]+$/.test(path) ? new Response('no', { status: answer }) : undefined,
      );

      // A server error may follow a create that went through, so the slot stays reserved.
      const unclear = await rig.createResponse();
      assert.equal(ApiError.parse(await unclear.json()).error.code, 'sandbox_unreachable');

      // A 4xx proves nothing was created, so the slot is released.
      answer = 400;
      const refused = await rig.createResponse();
      assert.equal(refused.status, 503);
      assert.equal(ApiError.parse(await refused.json()).error.code, 'sandbox_refused');

      rig.setIntercept(() => undefined);
      await rig.create();
      const full = await rig.createResponse();
      assert.equal(full.status, 409, 'the unclear attempt still holds one slot, the new session the other');
      assert.equal(ApiError.parse(await full.json()).error.code, 'sandbox_limit_reached');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a tool call during a run resumes a sandbox the Catalog has seen stopped, instead of failing',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();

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

test('a resume whose answer is lost keeps counting its sandbox toward the cap', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

  try {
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

    assert.notEqual((await rig.send(first.id, 'wake up')).status, 202);
    assert.ok(lost);
    await waitFor(
      () => rig.boxState(first.workspace.id),
      (state) => state === 'running',
    );

    const blocked = await rig.createResponse();
    assert.equal(blocked.status, 409, 'the resumed sandbox still holds the only slot');
    assert.equal(ApiError.parse(await blocked.json()).error.code, 'sandbox_limit_reached');
  } finally {
    await rig.close();
  }
});
