/**
 * Path: server/test/catalog-store.test.ts
 * Used by: bun run test.
 * Purpose: The provisioning marker's one-day hold on a cap slot, and the session lists' rows: newest activity first, archived rows in their own list by newest archive time, each paged by order key and moved atomically when a session's summary changes, a row that no longer parses left out without breaking the list, and a deleted session's tombstone refusing every write that could bring it back.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionCreation, StoredSessionSummary, WorkspaceEntry } from '@cloud-swe/protocol/storage';

import {
  adoptWorkspace,
  holdsProvisioning,
  indexSession,
  isDeleted,
  listSummaries,
  readWorkspace,
  refile,
  runningCount,
  tombstone,
  writeSummary,
} from '../src/sessions/catalog-store.ts';
import { memoryStorage } from './fakes.ts';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

const row = (n: number, updatedAt: string) =>
  StoredSessionSummary.parse({
    sessionId: id(n),
    activeConversationId: '1',
    title: `Session ${n}`,
    preview: null,
    run: { kind: 'idle' },
    openRequests: 0,
    baseRepo: null,
    archivedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt,
  });

const ids = (page: Awaited<ReturnType<typeof listSummaries>>) => page.sessions.map((session) => session.id);

test('the list is newest activity first, ties by ID, and pages by the last order key', async () => {
  const fake = memoryStorage();
  // SAFETY: the fake answers every storage call these functions make.
  const storage = fake as never;

  await writeSummary(storage, row(1, '2026-11-02T00:00:00.000Z'));
  await writeSummary(storage, row(2, '2026-11-03T00:00:00.000Z'));
  await writeSummary(storage, row(3, '2026-11-02T00:00:00.000Z'));

  const first = await listSummaries(storage, 'activity', undefined, 2);
  assert.deepEqual(ids(first), [id(2), id(3)]);
  assert.ok(first.next);
  const second = await listSummaries(storage, 'activity', first.next, 2);
  assert.deepEqual(ids(second), [id(1)]);
  assert.equal(second.next, undefined);

  // New activity moves the session to the top, and its old order key is gone.
  await writeSummary(storage, row(1, '2026-11-04T00:00:00.000Z'));
  assert.deepEqual(ids(await listSummaries(storage, 'activity', undefined, 10)), [id(1), id(2), id(3)]);
  assert.equal([...fake.rows.keys()].filter((key) => key.startsWith('activity:')).length, 3);

  // A row that no longer parses is left out; the cursor still moves past it.
  fake.rows.set(`activity:2026-11-05T00:00:00.000Z:${id(4)}`, { unparsable: true });
  const page = await listSummaries(storage, 'activity', undefined, 1);
  assert.deepEqual(ids(page), []);
  assert.deepEqual(ids(await listSummaries(storage, 'activity', page.next, 1)), [id(1)]);
});

test('an archived row is only in the archived list, newest archived first, and moves back when unarchived', async () => {
  const fake = memoryStorage();
  // SAFETY: the fake answers every storage call these functions make.
  const storage = fake as never;
  const archived = (n: number, at: string) => ({ ...row(n, '2026-11-02T00:00:00.000Z'), archivedAt: at });

  await writeSummary(storage, row(1, '2026-11-02T00:00:00.000Z'));
  await writeSummary(storage, archived(2, '2026-11-05T00:00:00.000Z'));
  await writeSummary(storage, archived(3, '2026-11-06T00:00:00.000Z'));

  assert.deepEqual(ids(await listSummaries(storage, 'activity', undefined, 10)), [id(1)]);
  const first = await listSummaries(storage, 'archived', undefined, 1);
  assert.deepEqual(ids(first), [id(3)]);
  assert.deepEqual(ids(await listSummaries(storage, 'archived', first.next, 1)), [id(2)]);

  await writeSummary(storage, row(3, '2026-11-07T00:00:00.000Z'));
  assert.deepEqual(ids(await listSummaries(storage, 'activity', undefined, 10)), [id(3), id(1)]);
  assert.deepEqual(ids(await listSummaries(storage, 'archived', undefined, 10)), [id(2)]);
  assert.equal(fake.rows.get(`summary:${id(3)}`), `activity:2026-11-07T00:00:00.000Z:${id(3)}`);
});

test("a deleted session's tombstone unlists it and refuses every write that could bring it back", async () => {
  const fake = memoryStorage();
  // SAFETY: the fake answers every storage call these functions make.
  const storage = fake as never;
  const archived = { ...row(1, '2026-11-02T00:00:00.000Z'), archivedAt: '2026-11-03T00:00:00.000Z' };

  await writeSummary(storage, archived);
  await tombstone(storage, id(1));
  assert.ok(await isDeleted(storage, id(1)));
  assert.deepEqual(ids(await listSummaries(storage, 'archived', undefined, 10)), []);
  assert.equal(fake.rows.get(`summary:${id(1)}`), undefined);

  // A list row the Thread was still writing, or one a replayed creation indexes, is dropped.
  await writeSummary(storage, row(1, '2026-11-04T00:00:00.000Z'));

  const creation = SessionCreation.parse({
    request: { operationId: id(9) },
    template: 'base',
    model: { provider: 'anthropic', id: 'm', effort: 'high' },
    sessionId: id(1),
    workspaceId: id(8),
    createdAt: '2026-11-01T00:00:00.000Z',
  });

  await indexSession(storage, creation, row(1, '2026-11-04T00:00:00.000Z'));
  assert.deepEqual(ids(await listSummaries(storage, 'activity', undefined, 10)), []);

  // A replacement sandbox that raced the deletion is handed to the sweep at once.
  const replacement = WorkspaceEntry.parse({
    id: id(8),
    sessionId: id(1),
    provider: 'docker',
    sandboxId: id(7),
    state: 'running',
    lastActiveAt: '2026-11-04T00:00:00.000Z',
  });

  await adoptWorkspace(storage, replacement);
  assert.deepEqual(await readWorkspace(storage, id(8)), { ...replacement, state: 'deleted', deletePending: true });
  const alarm = fake.alarm();
  assert.ok(alarm !== null && alarm <= Date.now());

  // Tombstoning again keeps the first request time.
  const first = fake.rows.get(`deleted:${id(1)}`);
  await tombstone(storage, id(1));
  assert.deepEqual(fake.rows.get(`deleted:${id(1)}`), first);
});

test('a stale archived row is filed where the Thread says, unless the Thread already moved it', async () => {
  const fake = memoryStorage();
  // SAFETY: the fake answers every storage call these functions make.
  const storage = fake as never;
  const stale = { ...row(1, '2026-11-02T00:00:00.000Z'), archivedAt: '2026-11-03T00:00:00.000Z' };

  await writeSummary(storage, stale);
  await refile(storage, stale, null);
  assert.deepEqual(ids(await listSummaries(storage, 'activity', undefined, 10)), [id(1)]);
  assert.deepEqual(ids(await listSummaries(storage, 'archived', undefined, 10)), []);

  // The Thread wrote a newer row first: the refile of the old one changes nothing.
  const newer = { ...row(1, '2026-11-05T00:00:00.000Z'), archivedAt: '2026-11-06T00:00:00.000Z' };
  await writeSummary(storage, newer);
  await refile(storage, stale, null);
  assert.deepEqual(ids(await listSummaries(storage, 'archived', undefined, 10)), [id(1)]);
  assert.deepEqual(ids(await listSummaries(storage, 'activity', undefined, 10)), []);
});

test('a provisioning marker holds its slot for a day, then neither counts nor excuses a retry from the cap', async () => {
  const fake = memoryStorage();
  // SAFETY: the fake answers every storage call these functions make.
  const storage = fake as never;
  const hour = 60 * 60 * 1000;

  await fake.put(`provisioning:${id(1)}`, Date.now() - 23 * hour);
  await fake.put(`provisioning:${id(2)}`, Date.now() - 25 * hour);

  assert.equal(await holdsProvisioning(storage, id(1)), true);
  assert.equal(await holdsProvisioning(storage, id(2)), false, 'a retry must win a slot again');
  assert.equal(await holdsProvisioning(storage, id(3)), false);
  assert.equal(await runningCount(storage), 1);
});
