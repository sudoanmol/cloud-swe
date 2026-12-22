/**
 * Path: server/test/workspace-store.test.ts
 * Used by: bun run test.
 * Purpose: The rows behind sandboxes: the one-day hold a sandbox being made has on a cap slot, a creation written with its slot, a deleted session that no late write can bring back, and the cap refusing the sandbox past it.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { WorkspaceEntry } from '@cloud-swe/protocol/storage';

import type { StateDb } from '../src/db/state.ts';
import { admitReplacement, newCreation } from '../src/workspaces/provision.ts';
import {
  adoptWorkspace,
  changeWorkspace,
  holdsProvisioning,
  installationId,
  readCreation,
  readReplacement,
  readWorkspace,
  releaseSession,
  runningCount,
  sessionCreation,
  writeCreation,
} from '../src/workspaces/store.ts';
import { memoryDb } from './fakes.ts';

const HOUR = 3_600_000;

/** An admitted creation, before its sandbox has a row. */
function admitted(db: StateDb) {
  const model = { provider: 'anthropic', id: 'm', effort: 'high' } as const;
  const request = { operationId: crypto.randomUUID() };
  const creation = newCreation({ request, template: 'base', model }, crypto.randomUUID());
  writeCreation(db, creation);

  return creation;
}

const entry = ({ workspaceId, sessionId }: ReturnType<typeof admitted>, state: WorkspaceEntry['state'] = 'running') =>
  WorkspaceEntry.parse({
    id: workspaceId,
    sessionId,
    provider: 'docker',
    sandboxId: workspaceId,
    state,
    lastActiveAt: new Date().toISOString(),
  });

test('a sandbox being made holds a slot for a day, then neither counts nor excuses a retry from the cap', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const db = memoryDb();
  const old = admitted(db);
  t.mock.timers.tick(2 * HOUR);
  const recent = admitted(db);
  assert.equal(runningCount(db), 2);

  t.mock.timers.tick(23 * HOUR);
  assert.equal(holdsProvisioning(db, recent.workspaceId), true);
  assert.equal(holdsProvisioning(db, old.workspaceId), false, 'a retry must win a slot again');
  assert.equal(runningCount(db), 1);

  // The row takes the slot over, and only a running sandbox keeps one.
  adoptWorkspace(db, entry(recent));
  assert.equal(holdsProvisioning(db, recent.workspaceId), false);
  assert.equal(runningCount(db), 1);
  assert.equal(runningCount(db, recent.workspaceId), 0);
  changeWorkspace(db, recent.workspaceId, (current) => ({ ...current, state: 'stopped' }));
  assert.equal(runningCount(db), 0);
});

test("a deleted session's sandboxes go to the sweep, and nothing written late brings one back", () => {
  const db = memoryDb();
  const creation = admitted(db);
  adoptWorkspace(db, entry(creation));
  const replacement = admitReplacement(db, { MAX_SANDBOXES: '5' }, creation.sessionId, creation.workspaceId);
  assert.ok(replacement.ok);

  releaseSession(db, creation.sessionId);
  const { operationId } = creation.request;
  assert.equal(readCreation(db, operationId)?.deleted, true, 'a retried creation finds its session deleted');
  assert.equal(sessionCreation(db, creation.sessionId), undefined);
  assert.deepEqual(
    [readWorkspace(db, creation.workspaceId)?.state, readWorkspace(db, creation.workspaceId)?.deletePending],
    ['deleted', true],
  );

  // The replacement raced the deletion: its sandbox is handed to the sweep as soon as it has a row.
  adoptWorkspace(db, entry(replacement.creation));
  assert.deepEqual(
    [
      readWorkspace(db, replacement.creation.workspaceId)?.state,
      readWorkspace(db, replacement.creation.workspaceId)?.deletePending,
    ],
    ['deleted', true],
  );

  changeWorkspace(db, creation.workspaceId, (current) => ({ ...current, state: 'running' }));
  assert.equal(
    readWorkspace(db, creation.workspaceId)?.state,
    'deleted',
    'a late read of the provider changes nothing',
  );
  assert.equal(runningCount(db), 0);
});

test('retried messages share one replacement, which needs a slot of its own', () => {
  const db = memoryDb();
  const creation = admitted(db);
  adoptWorkspace(db, entry(creation, 'deleted'));
  const other = admitted(db);

  const replace = (max: string) =>
    admitReplacement(db, { MAX_SANDBOXES: max }, creation.sessionId, creation.workspaceId);

  assert.deepEqual(replace('1'), { ok: false, reason: 'limit' });
  assert.equal(readReplacement(db, creation.workspaceId), undefined);
  const first = replace('2');
  assert.ok(first.ok);
  assert.deepEqual(replace('1'), first, 'a stored one is not counted against itself');
  assert.equal(first.creation.sessionId, creation.sessionId);
  assert.notEqual(first.creation.workspaceId, creation.workspaceId);
  assert.ok(holdsProvisioning(db, other.workspaceId));
});

test('an installation keeps its ID', () => {
  const db = memoryDb();
  assert.equal(installationId(db), installationId(db));
  assert.notEqual(installationId(db), installationId(memoryDb()));
});
