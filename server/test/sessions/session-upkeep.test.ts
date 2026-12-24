import assert from 'node:assert/strict';
import { readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { readCreation } from '../../src/sandboxes/store.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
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

const gone = async (rig: Rig, id: string) => (await rig.api(`/v1/sessions/${id}`)).status === 404;

test('a sweep every hour deletes expired sessions, then their sandboxes, and one it cannot delete holds up no other', async () => {
  const timers = heldTimers();
  await using rig = await lifecycleRig();

  try {
    const stuck = await rig.create();
    const next = await rig.create();
    // Its first sweep, at start, finds nothing to delete.
    rig.services().start();
    await waitFor(() => rig.requests('GET', /^\/workspaces$/).length, Boolean);

    await rig.retire(stuck.id);
    await rig.retire(next.id, new Date(1));
    const allow = refuse(rig, 'DELETE', `OLD.id = '${stuck.id}'`);

    const output = await printed(async () => {
      await waitFor(() => timers.end(HOUR), Boolean);
      await waitFor(async () => (await rig.boxState(next.workspace.id)) === 'deleted', Boolean);
    });

    assert.match(output, /Session deletion failed/);
    assert.equal(await gone(rig, next.id), true);
    assert.equal(await gone(rig, stuck.id), false);

    allow();
    await waitFor(() => timers.end(HOUR), Boolean);
    await waitFor(() => gone(rig, stuck.id), Boolean);
  } finally {
    timers.restore();
  }
});

test('a chat file closes after ten minutes without use, never under a stream, and opens again on use', async () => {
  const timers = heldTimers();
  await using rig = await lifecycleRig({ KEEPALIVE_INTERVAL_SECONDS: '1' });

  try {
    const { id } = await rig.create();

    const open = () =>
      readdirSync('/proc/self/fd').some((fd) => {
        try {
          return readlinkSync(join('/proc/self/fd', fd)).endsWith(`${id}.db`);
        } catch {
          return false;
        }
      });

    const idle = () => timers.end(10 * 60 * 1000);
    const stream = await rig.events(id);
    await stream.next();
    await waitFor(idle, Boolean);
    // The next wait begins once the job has found the file in use.
    await waitFor(idle, Boolean);
    assert.equal(open(), true, 'the stream keeps it open');
    await rig.accepted(await rig.send(id, 'Hello'));
    await stream.until(({ session }) => session.run.kind === 'completed');

    const said = await rig.history(id);
    await stream.close();
    await waitFor(() => (idle(), !open()), Boolean);
    assert.deepEqual(await rig.history(id), said);
    assert.equal(open(), true);
  } finally {
    timers.restore();
  }
});

test('a list row that could not be saved is saved half a minute later, or when the chat opens after a crash', async () => {
  const timers = heldTimers();
  await using rig = await lifecycleRig();

  try {
    const { id } = await rig.create();
    const allow = refuse(rig, 'UPDATE OF activity');

    const output = await printed(async () => {
      await rig.run(id, 'Hello');
    }, /Job activity failed/);

    assert.match(output, /Job activity failed/);
    allow();
    await waitFor(() => timers.end(30_000), Boolean);
    const saved = await waitFor(
      () => rig.row(id),
      (summary) => summary?.run.kind === 'completed',
    );
    assert.equal(saved?.preview, 'Test answer');

    // As a crash between the end of the run and the save leaves it.
    const lost = { ...rig.store(id).activity(), run: { kind: 'running', runId: crypto.randomUUID() } as const };
    rig.store(id).saveActivity(lost);
    await rig.restart();
    assert.equal((await rig.row(id))?.run.kind, 'running');
    await rig.snapshot(id);
    await waitFor(
      () => rig.row(id),
      (summary) => summary?.run.kind === 'completed',
    );
  } finally {
    timers.restore();
  }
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
