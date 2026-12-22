/**
 * Path: server/test/sandbox-wake.test.ts
 * Used by: bun run test.
 * Purpose: Client activity: a files or changes read wakes a sleeping sandbox under the cap without starting a run, sets its deadline to the idle TTL each time, refuses a full cap or a deleted sandbox plainly, and a renew that lands on a sandbox paused since its wake leaves it asleep.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { DirectoryListing } from '@cloud-swe/protocol/files';

import { sandboxTtls } from '../src/workspaces/settings.ts';
import { lifecycleRig } from './lifecycle-rig.ts';

const { idle: IDLE_TTL } = sandboxTtls({ KEEPALIVE_INTERVAL_SECONDS: 120 });

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

const files = (rig: Rig, sessionId: string) => rig.api(`/v1/sessions/${sessionId}/files`);

const refused = async (response: Response, status: number) => {
  const body: unknown = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));

  return ApiError.parse(body).error.code;
};

const renewals = (rig: Rig, workspaceId: string) =>
  rig
    .requests('POST', new RegExp(`^/workspaces/${workspaceId}/ttl$`))
    .filter(({ body }) => body.includes(`"ttlSeconds":${IDLE_TTL}`)).length;

test(
  'a read wakes a sleeping sandbox with no run, and each read sets its idle deadline',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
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
    } finally {
      await rig.close();
    }
  },
);

test(
  'a read is refused on a full cap and on a deleted sandbox, and wakes or makes nothing',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '1' });

    try {
      const asleep = await rig.create();
      await rig.sandbox(asleep.workspace.id, '/stop', '{}');
      // The creation finds the cap full by stored state, checks the provider, and takes the sleeping sandbox's slot.
      const awake = await rig.create();

      assert.equal(await refused(await files(rig, asleep.id), 409), 'sandbox_limit_reached');
      assert.equal(await rig.boxState(asleep.workspace.id), 'stopped');
      assert.equal(await rig.boxState(awake.workspace.id), 'running');

      // A deleted sandbox is never replaced by a read.
      const creates = rig.requests('PUT', /^\/workspaces\/[^/]+$/).length;

      const removed = await fetch(new URL(`/workspaces/${asleep.workspace.id}`, process.env.DOCKER_SANDBOX_URL), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN },
      });

      assert.equal(removed.status, 200);
      assert.equal(await refused(await files(rig, asleep.id), 409), 'sandbox_deleted');
      assert.equal(rig.requests('PUT', /^\/workspaces\/[^/]+$/).length, creates);
      assert.equal((await rig.session(asleep.id)).workspace.id, asleep.workspace.id);
    } finally {
      await rig.close();
    }
  },
);

// SandboxCap.RenewResumes.cfg's ordering: the wake counts the sandbox, the read runs, it pauses, an inspect gives its
// slot to another sandbox, and then the renew lands. The renew must leave it asleep, or two would run under a cap of one.
test(
  'a renew that lands after the woken sandbox paused and lost its slot leaves it asleep',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ MAX_SANDBOXES: '1' });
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
      await rig.close();
    }
  },
);
