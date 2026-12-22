/**
 * Path: server/test/sandbox-sweep.test.ts
 * Used by: bun run test.
 * Purpose: The sweep that deletes idle and orphaned sandboxes: it decides on each one's state at that moment, touches only this installation's, retries a failed delete, does nothing on a failed list, and leaves a sandbox whose create is in flight.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { DockerListed } from '../src/workspaces/docker.ts';
import { changeWorkspace } from '../src/workspaces/store.ts';
import { type Intercept, lifecycleRig } from './lifecycle-rig.ts';
import { waitFor } from './rig.ts';
import { sandboxLedger } from './sandbox-reader.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

const LONG_AGO = new Date(0).toISOString();

const sweep = (rig: Rig) => rig.services().sweep();

/** Makes the sandbox idle past the delete limit. */
const idle = (rig: Rig, workspaceId: string) =>
  changeWorkspace(rig.services().db, workspaceId, (entry) => ({ ...entry, lastActiveAt: LONG_AGO }));

/** The provider's list, with the sandboxes in `ids` past the age limit. */
const agedList =
  (ids: ReadonlySet<string>): Intercept =>
  async ({ method, path }, forward) => {
    if (method !== 'GET' || path !== '/workspaces') return undefined;
    const listed = DockerListed.parse(await (await forward()).json());

    return Response.json(listed.map((info) => (ids.has(info.id) ? { ...info, startedAt: 0 } : info)));
  };

/** How many times the server asked the provider to delete this sandbox. */
const deletes = (rig: Rig, id: string) => rig.requests('DELETE', new RegExp(`^/workspaces/${id}$`)).length;

test('the sweep decides on each sandbox as it is then, not as it was when the sweep began', async () => {
  const rig = await lifecycleRig();

  try {
    const sessions = [await rig.create(), await rig.create()];

    for (const { workspace } of sessions) idle(rig, workspace.id);

    // Hold the sweep's first delete at the provider while the other sandbox gets a message.
    let deleting: string | undefined;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));

    rig.setIntercept(async ({ method, path }, forward) => {
      if (method !== 'DELETE' || deleting !== undefined) return undefined;
      deleting = path.split('/')[2];
      await gate;

      return forward();
    });

    const swept = sweep(rig);
    await waitFor(() => deleting);
    const survivor = sessions.find(({ workspace }) => workspace.id !== deleting);
    assert.ok(survivor);

    try {
      await rig.accepted(await rig.send(survivor.id, 'still here'));
    } finally {
      release();
    }

    await swept;
    assert.equal(await rig.boxState(deleting ?? ''), 'deleted');
    assert.equal(await rig.boxState(survivor.workspace.id), 'running', 'activity during the sweep saved it');
    await rig.settled(survivor.id);
  } finally {
    await rig.close();
  }
});

test("the sweep deletes this installation's idle and orphaned sandboxes once each, and touches no others", async () => {
  const rig = await lifecycleRig();
  // Made straight in the double, so the rig's close never deletes them.
  const unrecorded = sandboxLedger();

  try {
    const recorded = await rig.create();
    const orphan = await rig.unrecordedBox(rig.installationId());
    const foreign = await rig.unrecordedBox(crypto.randomUUID());
    const unstamped = await rig.unrecordedBox();
    const boxes = [orphan, foreign, unstamped];

    for (const id of boxes) unrecorded.add(id);

    await sweep(rig);
    assert.equal(await rig.boxState(orphan), 'running', 'one this young may be a create in flight');

    // From here every sandbox is old, and the first delete of each fails.
    const failed = new Set<string>();
    const aged = agedList(new Set([...boxes, recorded.workspace.id]));

    rig.setIntercept((request, forward) => {
      if (request.method !== 'DELETE' || failed.has(request.path)) return aged(request, forward);
      failed.add(request.path);

      return new Response('down', { status: 503 });
    });

    await sweep(rig);
    assert.equal(await rig.boxState(orphan), 'running');
    assert.equal(deletes(rig, recorded.workspace.id), 0, 'a sandbox in use stays, however old it is');

    idle(rig, recorded.workspace.id);
    await sweep(rig);
    assert.equal(await rig.boxState(orphan), 'deleted', 'the next sweep tries again');
    assert.equal(await rig.boxState(recorded.workspace.id), 'running');

    await sweep(rig);
    assert.equal(await rig.boxState(recorded.workspace.id), 'deleted');

    await sweep(rig);
    assert.deepEqual(
      [orphan, recorded.workspace.id].map((id) => deletes(rig, id)),
      [2, 2],
      'no delete is repeated',
    );
    assert.equal(await rig.boxState(foreign), 'running', "another installation's sandbox is never touched");
    assert.equal(await rig.boxState(unstamped), 'running', 'nor is one that carries no installation');
    assert.deepEqual(
      [foreign, unstamped].map((id) => deletes(rig, id)),
      [0, 0],
    );
  } finally {
    await rig.close();
    await unrecorded.deleteAll();
  }
});

test('a failed list deletes no orphan, and the idle sandboxes still go', async () => {
  const rig = await lifecycleRig();
  const unrecorded = sandboxLedger();

  try {
    const { workspace } = await rig.create();
    const orphan = await rig.unrecordedBox(rig.installationId());
    unrecorded.add(orphan);
    idle(rig, workspace.id);

    rig.setIntercept(({ method, path }) =>
      method === 'GET' && path === '/workspaces' ? new Response('down', { status: 503 }) : undefined,
    );
    await sweep(rig);
    assert.equal(await rig.boxState(workspace.id), 'deleted');
    assert.equal(deletes(rig, orphan), 0);

    rig.setIntercept(agedList(new Set([orphan])));
    await sweep(rig);
    assert.equal(await rig.boxState(orphan), 'deleted');
  } finally {
    await rig.close();
    await unrecorded.deleteAll();
  }
});

test('a sandbox whose create is in flight is not taken for an orphan', async () => {
  const rig = await lifecycleRig();

  try {
    // The sandbox exists at the provider, and its row is only written once this answer arrives: after a whole sweep.
    rig.setIntercept(async ({ method }, forward) => {
      if (method !== 'PUT') return undefined;
      const created = await forward();
      await sweep(rig);

      return created;
    });

    // Creation checks that its sandbox runs, so it fails if the sweep took that sandbox for an orphan.
    const { workspace } = await rig.create();
    assert.equal(workspace.state, 'running');
    assert.equal(rig.requests('GET', /^\/workspaces$/).length, 1);
    assert.equal(deletes(rig, workspace.id), 0);
  } finally {
    await rig.close();
  }
});
