/**
 * Path: server/test/sandbox-sweep.test.ts
 * Used by: bun run test.
 * Purpose: The Catalog's idle and orphan sandbox delete sweeps: re-reading current state mid-sweep, orphan Catalog isolation and retries, list-failure fail-safe, and in-flight create protection.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { lifecycleRig, type SandboxRequest } from './lifecycle-rig.ts';
import { sandboxLedger, waitFor } from './rig.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

function hold(rig: Rig, match: (request: SandboxRequest) => boolean) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;

  rig.setIntercept(async (request, forward) => {
    if (held || !match(request)) return undefined;
    held = true;
    await gate;

    return forward();
  });

  return { held: () => held, release };
}

const deletePaths = (rig: Rig, ids: string[]) =>
  rig.log.filter(({ method, path }) => method === 'DELETE' && ids.some((id) => path === `/workspaces/${id}`));

test(
  'the idle sweep decides on each sandbox as it is now, not as it was when the sweep began',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000347' });

    try {
      const a = await rig.create();
      const b = await rig.create();

      // Hold the sweep's first delete at the provider while the other sandbox wakes up with new activity.
      let deleting: string | undefined;

      const firstDelete = hold(rig, ({ method, path }) => {
        if (method !== 'DELETE') return false;
        deleting = /^\/workspaces\/([^/]+)$/.exec(path)?.[1];

        return deleting !== undefined;
      });

      let survivor = a;
      let listsBefore = 0;

      try {
        await waitFor(
          async () => firstDelete.held(),
          (held) => held,
        );

        survivor = deleting === a.workspace.id ? b : a;
        listsBefore = rig.requests('GET', /^\/workspaces$/).length;
        await rig.accepted(await rig.send(survivor.id, 'me too'));
      } finally {
        firstDelete.release();
      }

      await waitFor(
        () => rig.boxState(deleting ?? ''),
        (state) => state === 'deleted',
      );
      // The sweep lists /workspaces only after finishing all its idle deletes.
      await waitFor(
        async () => rig.requests('GET', /^\/workspaces$/).length,
        (count) => count > listsBefore,
      );
      assert.equal(await rig.boxState(survivor.workspace.id), 'running', 'activity during the sweep saved it');
    } finally {
      await rig.close();
    }
  },
);

test(
  "the sweep deletes this Catalog's idle and orphaned sandboxes once, retrying a failed delete, and touches nothing else",
  { timeout: 60_000 },
  async () => {
    // Three seconds.
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000347' });
    // Made straight in the double, so the rig's close never deletes them.
    const unrecorded = sandboxLedger();

    try {
      const recorded = await rig.create();
      const orphan = await rig.unrecordedBox(rig.installationId());
      const foreign = await rig.unrecordedBox(crypto.randomUUID());
      const unstamped = await rig.unrecordedBox();

      for (const id of [orphan, foreign, unstamped]) unrecorded.add(id);

      let failOnce = true;

      rig.setIntercept(({ method, path }) => {
        if (method !== 'DELETE' || path !== `/workspaces/${orphan}` || !failOnce) return undefined;
        failOnce = false;

        return new Response('down', { status: 503 });
      });

      // Activity keeps the recorded sandbox from going idle while the orphan comes of age, though its own box is older.
      await setTimeout(1000);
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

      // The orphan's first delete fails while the recorded sandbox, listed and as old, is left alone. Later sweeps
      // retry the orphan and delete the recorded sandbox once it goes idle; neither is deleted again.
      const paths = deletePaths(rig, [orphan, recordedId]).map(({ path }) => path);
      assert.equal(paths[0], `/workspaces/${orphan}`, 'orphan is swept first while recorded sandbox is still active');
      assert.equal(deletePaths(rig, [orphan]).length, 2, 'failed orphan delete is retried once and succeeds');
      assert.equal(deletePaths(rig, [recordedId]).length, 1, 'recorded sandbox is deleted once after going idle');
      assert.equal(await rig.boxState(foreign), 'running', "another Catalog's sandbox is never touched");
      assert.equal(await rig.boxState(unstamped), 'running', 'nor one from before sandboxes carried a Catalog ID');
      assert.deepEqual(deletePaths(rig, [foreign, unstamped]), []);

      // A later sweep deletes a newly idled sandbox without re-deleting the earlier deleted one.
      const later = await rig.create();
      await waitFor(
        () => rig.boxState(later.workspace.id),
        (state) => state === 'deleted',
      );
      assert.equal(deletePaths(rig, [recordedId]).length, 1, 'already-deleted sandbox is not deleted again');
    } finally {
      await rig.close();
      await unrecorded.deleteAll();
    }
  },
);

test(
  'a failed list deletes no orphan, the idle delete still runs, and recovery cleans the orphan',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0000347' });
    // Made straight in the double, so the rig's close never deletes it.
    const unrecorded = sandboxLedger();

    try {
      let failList = true;

      rig.setIntercept(({ method, path }) =>
        failList && method === 'GET' && path === '/workspaces' ? new Response('down', { status: 503 }) : undefined,
      );

      const session = await rig.create();
      const orphan = await rig.unrecordedBox(rig.installationId());
      unrecorded.add(orphan);

      await waitFor(
        () => rig.boxState(session.workspace.id),
        (state) => state === 'deleted',
      );
      await waitFor(
        async () => rig.requests('GET', /^\/workspaces$/).length,
        (count) => count >= 1,
      );

      assert.equal(await rig.boxState(orphan), 'running');
      assert.deepEqual(deletePaths(rig, [orphan]), []);

      // Once listing recovers and a later sweep runs, the aged orphan is deleted.
      failList = false;
      const trigger = await rig.create();
      await waitFor(
        () => rig.boxState(orphan),
        (state) => state === 'deleted',
      );
      await waitFor(
        () => rig.boxState(trigger.workspace.id),
        (state) => state === 'deleted',
      );
    } finally {
      await rig.close();
      await unrecorded.deleteAll();
    }
  },
);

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
