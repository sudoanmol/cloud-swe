/**
 * Path: server/test/sandbox-cap.test.ts
 * Used by: bun run test.
 * Purpose: The running-sandbox cap and TLA+ SandboxCap counterexample replays: what counts toward MAX_SANDBOXES at creation, resume, keep-alive and sweep races.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ApiError, CreateSessionResponse } from '@cloud-swe/protocol';

import { lifecycleRig, type SandboxRequest } from './lifecycle-rig.ts';
import { waitFor } from './rig.ts';
import { commandIdentity, commandProgress } from './sandbox-reader.ts';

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
      const resumes = rig.requests('POST', /\/resume$/);
      assert.ok(resumes.length >= 1, 'the stopped sandbox was resumed');
      assert.ok(
        resumes.every(({ path }) => path === `/workspaces/${first.workspace.id}/resume`),
        'only the target sandbox was resumed',
      );
      assert.equal(await rig.boxState(first.workspace.id), 'running');
      assert.equal((await rig.session(first.id)).workspace.state, 'running');
    } finally {
      await rig.close();
    }
  },
);

const limitCode = async (response: Response) => ApiError.parse(await response.json()).error.code;

test('creations that arrive together never go over MAX_SANDBOXES', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '2' });

  try {
    let anyRefused = false;

    // Every provider create is held until a creation is refused, so the cap check that refuses it runs while the
    // others are in flight. Were all three admitted, none is refused and the holds end after 20 s.
    rig.setIntercept(async ({ method, path }, forward) => {
      if (method !== 'PUT' || !/^\/workspaces\/[^/]+$/.test(path)) return undefined;
      await waitFor(async () => anyRefused, Boolean, 20_000).catch(() => undefined);

      return forward();
    });

    const create = async () => {
      const response = await rig.createResponse();

      if (response.status === 409) anyRefused = true;

      return response;
    };

    const responses = await Promise.all([create(), create(), create()]);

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
      let holdResume = false;

      // Once the resume is sent, the sandbox reads `starting` until the test lets it finish.
      rig.setIntercept(({ method, path }) => {
        if (method === 'POST' && path === `/workspaces/${a.workspace.id}/resume`) holdResume = true;

        return holdResume && method === 'GET' && path === `/workspaces/${a.workspace.id}`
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

      holdResume = false;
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

test('a resume whose answer is lost keeps counting its sandbox toward the cap', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '1', SANDBOX_STATE_CACHE_MS: '200' });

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

// The tests below replay counterexamples of specs/SandboxCap.tla against the real server.

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

/**
 * Holds the first sandbox request `match` accepts until `release()`. Held as a `request`, it has not reached the
 * provider yet. Held as an `answer`, the provider has acted and the server has not heard.
 */
function hold(rig: Rig, part: 'request' | 'answer', match: (request: SandboxRequest) => boolean) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;

  rig.setIntercept(async (request, forward) => {
    if (held || !match(request)) return undefined;
    held = true;
    const early = part === 'answer' ? await forward() : undefined;
    await gate;

    return early ?? forward();
  });

  return { held: () => held, release };
}

const inspectOf = (id: string) => (request: SandboxRequest) =>
  request.method === 'GET' && request.path === `/workspaces/${id}`;

const resumeOf = (id: string) => (request: SandboxRequest) =>
  request.method === 'POST' && request.path === `/workspaces/${id}/resume`;

test(
  'a sandbox paused mid-run keeps its slot while its keep-alive resume is on the way',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({
      MAX_SANDBOXES: '1',
      KEEPALIVE_INTERVAL_SECONDS: '1',
      SANDBOX_STATE_CACHE_MS: '200',
    });

    try {
      const first = await rig.create();
      const id = first.workspace.id;
      await rig.accepted(await rig.send(first.id, 'go', undefined, rig.bash('printf started; sleep 20')));
      const dispatched = await waitFor(async () => rig.requests('POST', /\/commands$/)[0]);
      // The command runs before the sandbox stops under it.
      await waitFor(
        () => commandProgress(commandIdentity(dispatched.body)),
        (progress) => progress?.output.includes('started') === true,
      );

      // Hold the keep-alive's active resume before stopping the sandbox, so its in-flight resume is already registered
      // when the state read inspects the pause (otherwise a command poll could inspect the pause before keep-alive runs).
      const resume = hold(rig, 'request', resumeOf(id));

      try {
        await waitFor(resume.held, Boolean);
        await rig.sandbox(id, '/stop', '{}');

        // A state read sees the pause. It must not give the slot away under the resume.
        await waitFor(
          () => rig.session(first.id),
          (s) => s.workspace.state === 'stopped',
          40_000,
        );

        const second = await rig.createResponse();
        assert.equal(second.status, 409);
        assert.equal(await limitCode(second), 'sandbox_limit_reached');
      } finally {
        resume.release();
      }

      await waitFor(
        () => rig.boxState(id),
        (state) => state === 'running',
      );
      assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 1, 'no second sandbox was made');
    } finally {
      await rig.close();
    }
  },
);

test(
  'a keep-alive tick resumes a sandbox that lost its slot only once the cap has room',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '1', KEEPALIVE_INTERVAL_SECONDS: '1' });

    try {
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
      await waitFor(
        async () => rig.requests('POST', /\/commands$/).length,
        (count) => count >= 1,
      );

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
    } finally {
      await rig.close();
    }
  },
);

test('a slow inspect never frees the slot of a sandbox resumed since', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

  try {
    const first = await rig.create();
    const id = first.workspace.id;
    await rig.sandbox(id, '/stop', '{}');

    // A creation at the full cap inspects the sandbox and reads `stopped`, but the answer is slow.
    const inspect = hold(rig, 'answer', inspectOf(id));
    const second = rig.createResponse();
    await waitFor(inspect.held, Boolean);

    // Meanwhile a message resumes the sandbox.
    await rig.accepted(await rig.send(first.id, 'wake up'));
    assert.equal(await rig.boxState(id), 'running');

    inspect.release();
    const refused = await second;
    assert.equal(refused.status, 409, 'the old `stopped` did not free the slot');
    assert.equal(await limitCode(refused), 'sandbox_limit_reached');
    assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 1, 'no second sandbox was made');
  } finally {
    await rig.close();
  }
});

test(
  'a resume that read `running` just before the sandbox stopped and lost its slot is refused',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

    try {
      const first = await rig.create();
      const id = first.workspace.id;
      // A restarted server has no cached state, so the state read below goes to the provider.
      await rig.restart();

      // A message's resume inspects the sandbox and reads `running`, but the answer is slow.
      const inspect = hold(rig, 'answer', inspectOf(id));
      const waking = rig.send(first.id, 'wake up');
      await waitFor(inspect.held, Boolean);

      // Meanwhile the sandbox stops, a state read sees it, and a creation takes the freed slot.
      await rig.sandbox(id, '/stop', '{}');
      assert.equal((await rig.session(first.id)).workspace.state, 'stopped');
      const second = await rig.create();

      inspect.release();
      const refused = await waking;
      assert.equal(refused.status, 409);
      assert.equal(await limitCode(refused), 'sandbox_limit_reached');
      assert.equal(await rig.boxState(id), 'stopped', 'nothing resumed it past the cap');
      assert.equal(await rig.boxState(second.workspace.id), 'running');
    } finally {
      await rig.close();
    }
  },
);

test('a resume the delete sweep overtakes never resumes the claimed sandbox', { timeout: 60_000 }, async () => {
  // The production delete limit: the sweep comes only when the test makes the sandbox idle past it.
  const rig = await lifecycleRig();

  try {
    const first = await rig.create();
    const id = first.workspace.id;
    await rig.sandbox(id, '/stop', '{}');

    // A message's resume reads `stopped`, slowly. The sweep claims the sandbox meanwhile, and its delete is slow too.
    let releaseInspect = () => {};
    let releaseDelete = () => {};
    const inspectGate = new Promise<void>((resolve) => (releaseInspect = resolve));
    const deleteGate = new Promise<void>((resolve) => (releaseDelete = resolve));
    let inspected = false;
    let deleting = false;

    rig.setIntercept(async (request, forward) => {
      if (!inspected && inspectOf(id)(request)) {
        inspected = true;
        const answer = await forward();
        await inspectGate;

        return answer;
      }

      if (request.method === 'DELETE' && request.path === `/workspaces/${id}`) {
        deleting = true;
        await deleteGate;
      }

      return undefined;
    });

    try {
      const waking = rig.send(first.id, 'wake up');
      await waitFor(() => inspected, Boolean);

      // Only while the read is held does the sandbox fall idle past the delete limit, so the sweep always overtakes it.
      const swept = rig.expire(id);
      await waitFor(() => deleting, Boolean);
      releaseInspect();

      // The message gets a new sandbox, and the claimed one is never resumed. Only the claimed one is checked: the new
      // sandbox's first keep-alive tick resumes it whenever the run is still going, which load decides.
      await rig.accepted(await waking);
      assert.deepEqual(rig.log.filter(resumeOf(id)), [], 'no resume reached the claimed sandbox');
      assert.equal(await rig.boxState(id), 'stopped', 'the claimed sandbox stays stopped until its delete ends');
      assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, 2);
      assert.notEqual((await rig.session(first.id)).workspace.id, id);
      releaseDelete();
      await swept;
      assert.equal(await rig.boxState(id), 'deleted');
    } finally {
      releaseInspect();
      releaseDelete();
    }
  } finally {
    await rig.close();
  }
});
