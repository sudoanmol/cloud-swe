import assert from 'node:assert/strict';
import test from 'node:test';

import type { StateDb } from '../../src/db/state.ts';
import { admitReplacement, newCreation } from '../../src/sandboxes/provision.ts';
import {
  adoptWorkspace,
  changeWorkspace,
  heldProvisioning,
  installationId,
  readCreation,
  readWorkspace,
  releaseSession,
  sessionCreation,
  WorkspaceEntry,
  writeCreation,
} from '../../src/sandboxes/store.ts';
import { memoryDb } from '../support/fakes.ts';

const HOUR = 3_600_000;

/** An admitted creation, before its sandbox has a row. */
function admitted(db: StateDb) {
  const model = { provider: 'anthropic', id: 'm', effort: 'high' } as const;
  const request = { operationId: crypto.randomUUID() };
  const creation = newCreation({ request, model }, crypto.randomUUID());
  writeCreation(db, creation, 'docker');

  return creation;
}

const entry = ({ workspaceId, sessionId }: ReturnType<typeof admitted>, state: WorkspaceEntry['state'] = 'running') =>
  WorkspaceEntry.parse({
    id: workspaceId,
    sessionId,
    provider: 'docker',
    sandboxId: workspaceId,
    state,
    lastActiveAt: '2026-01-01T00:00:00.000Z',
  });

test('a create without an answer is remembered for a day, or until the sandbox has its row', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 29) });
  const db = memoryDb();
  const old = admitted(db);
  t.mock.timers.tick(2 * HOUR);
  const recent = admitted(db);

  t.mock.timers.tick(23 * HOUR);
  assert.equal(heldProvisioning(db, old.workspaceId), undefined);
  assert.equal(heldProvisioning(db, recent.workspaceId)?.provider, 'docker');
  adoptWorkspace(db, entry(recent));
  assert.equal(heldProvisioning(db, recent.workspaceId), undefined);
});

test("a deleted session's sandboxes go to the sweep, and nothing written late brings one back", () => {
  const db = memoryDb();
  const creation = admitted(db);
  adoptWorkspace(db, entry(creation));
  const replacement = admitReplacement(db, { WORKSPACE_BACKEND: 'docker' }, creation.sessionId, creation.workspaceId);
  assert.ok(replacement);

  releaseSession(db, creation.sessionId);
  const { operationId } = creation.request;
  assert.equal(readCreation(db, operationId)?.deleted, true, 'a retried creation finds its session deleted');
  assert.equal(sessionCreation(db, creation.sessionId), undefined);
  assert.equal(readWorkspace(db, creation.workspaceId)?.state, 'deleting');

  // The replacement raced the deletion: its sandbox is handed to the sweep as soon as it has a row.
  adoptWorkspace(db, entry(replacement));
  assert.equal(readWorkspace(db, replacement.workspaceId)?.state, 'deleting');

  changeWorkspace(db, creation.workspaceId, (current) => ({ ...current, state: 'running' }));
  assert.equal(
    readWorkspace(db, creation.workspaceId)?.state,
    'deleting',
    'a late read of the provider changes nothing',
  );
});

test('retried messages share one replacement', () => {
  const db = memoryDb();
  const creation = admitted(db);
  adoptWorkspace(db, entry(creation, 'deleted'));
  const replace = () => admitReplacement(db, { WORKSPACE_BACKEND: 'docker' }, creation.sessionId, creation.workspaceId);

  const first = replace();
  assert.ok(first);
  assert.deepEqual(replace(), first);
  assert.equal(first.sessionId, creation.sessionId);
  assert.notEqual(first.workspaceId, creation.workspaceId);
});

test('an installation keeps its ID', () => {
  const db = memoryDb();
  assert.equal(installationId(db), installationId(db));
  assert.notEqual(installationId(db), installationId(memoryDb()));
});
