import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { readCreation } from '../../src/sandboxes/store.ts';
import { lifecycleRig, type Rig, type SandboxRequest } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { model, printed, waitFor } from '../support/rig.ts';

const HOUR = 60 * 60 * 1000;

/** Notes every timer the server sets, so that a test can end a wait of minutes at once. */
function heldTimers() {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const waiting = new Map<unknown, { ms: number; run: () => void }>();

  const held = (run: () => void, ms = 0) => {
    const handle = set(run, ms);
    waiting.set(handle, { ms, run });

    return handle;
  };

  globalThis.setTimeout = Object.assign(held, set);

  globalThis.clearTimeout = (handle) => {
    waiting.delete(handle);
    clear(Number(handle));
  };

  return {
    /** Ends every wait of exactly `ms`, and says whether there was one. */
    end: (ms: number) => {
      const due = [...waiting].filter(([, timer]) => timer.ms === ms);

      for (const [handle, { run }] of due) {
        waiting.delete(handle);
        clear(Number(handle));
        run();
      }

      return due.length > 0;
    },
    restore: () => Object.assign(globalThis, { setTimeout: set, clearTimeout: clear }),
  };
}

/** Makes the database refuse a write to `sessions` until the returned function is called, as a full disk would. */
function refuse(rig: Rig, write: string, when = 'true') {
  const { sql } = rig.services().db;
  sql.exec(`CREATE TRIGGER refused BEFORE ${write} ON sessions WHEN ${when} BEGIN SELECT RAISE(ABORT, 'no'); END`);

  return () => sql.exec('DROP TRIGGER refused');
}

test('a sweep every hour deletes the sandboxes of deleted chats, and one it cannot delete holds up no other', async () => {
  const timers = heldTimers();
  await using rig = await lifecycleRig();

  try {
    const stuck = await rig.create();
    const next = await rig.create();
    // Its first sweep, at start, finds nothing to delete.
    rig.services().start();
    await waitFor(() => rig.requests('GET', /^\/workspaces$/).length, Boolean);

    // Past the route, which has them swept at once.
    for (const { id } of [stuck, next]) assert.ok((await rig.services().sessions.remove(id)).ok);
    const isStuck = ({ method, path }: SandboxRequest) => method === 'DELETE' && path.includes(stuck.workspace.id);
    rig.setIntercept((request) => (isStuck(request) ? new Response('down', { status: 503 }) : undefined));

    const output = await printed(async () => {
      await waitFor(() => timers.end(HOUR), Boolean);
      await waitFor(async () => (await rig.boxState(next.workspace.id)) === 'deleted', Boolean);
    });

    assert.match(output, /Sandbox not deleted/);
    assert.equal(await rig.boxState(stuck.workspace.id), 'running');

    rig.setIntercept(() => undefined);
    await waitFor(() => timers.end(HOUR), Boolean);
    await waitFor(async () => (await rig.boxState(stuck.workspace.id)) === 'deleted', Boolean);
  } finally {
    timers.restore();
  }
});

test('a list row that could not be saved is saved with the next change, or at the start after a crash', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  const allow = refuse(rig, 'UPDATE OF activity');
  await printed(async () => void (await rig.run(id, 'Hello')), /Session list row not saved/);
  allow();
  await rig.update(id, { title: 'Named' });
  const saved = await rig.row(id);
  assert.deepEqual([saved?.run.kind, saved?.preview], ['completed', 'Test answer']);

  // As a crash between the end of a run and the save of its row leaves them.
  const store = rig.store(id);
  store.saveActivity({ ...store.activity(), run: { kind: 'running', runId: crypto.randomUUID() } });
  store.setAwake(true);
  await rig.restart();

  await waitFor(
    () => rig.row(id),
    (summary) => summary?.run.kind === 'completed',
  );
});

test('a list row previews at most 200 characters of the newest message, and never half an emoji', async () => {
  await using rig = await lifecycleRig();

  const { id } = await rig.create();
  rig.setAnswer(() => modelAnswer(model.id, [], { text: 'a'.repeat(199) + '😀 and more' }));
  await rig.accepted(await rig.send(id, 'Hello'));
  await waitFor(
    () => rig.row(id),
    (summary) => summary?.run.kind === 'completed',
  );
  assert.equal((await rig.row(id))?.preview, 'a'.repeat(199));
  rig.setAnswer(() => modelAnswer(model.id, [], { text: 'b'.repeat(300) }));
  await rig.accepted(await rig.send(id, 'Again'));
  await waitFor(
    () => rig.row(id),
    (summary) => summary?.run.kind === 'completed' && summary.preview === 'b'.repeat(200),
  );
});

test('a creation cut off after its sandbox was made is finished by a retry, with that sandbox and session', async () => {
  await using rig = await lifecycleRig();
  const operationId = crypto.randomUUID();

  const allow = refuse(rig, 'INSERT');
  await printed(async () => assert.equal((await rig.createResponse(operationId)).status, 500));
  const intended = readCreation(rig.services().db, operationId)?.creation.sessionId;
  allow();
  await rig.restart();

  const response = await rig.createResponse(operationId);
  const { session } = CreateSessionResponse.parse(await response.json());
  await rig.services().workspaces.idle();
  const made = rig.creates().map(({ path }) => path);
  assert.deepEqual(made, [`/workspaces/${session.workspace.id}`]);
  assert.equal(session.id, intended);
  assert.equal((await rig.session(session.id)).workspace.state, 'running');
});
