/**
 * Path: server/test/sandbox-cap.test.ts
 * Used by: pnpm test.
 * Purpose: The running-sandbox cap and the delete sweep: what counts toward MAX_SANDBOXES at creation and resume, and which idle and orphaned sandboxes the sweep deletes.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ApiError, CreateSessionResponse } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { waitFor } from './rig.ts';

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

const limitCode = async (response: Response) => ApiError.parse(await response.json()).error.code;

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
