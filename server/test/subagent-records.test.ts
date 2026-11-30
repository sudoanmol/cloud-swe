/**
 * Path: server/test/subagent-records.test.ts
 * Used by: pnpm test.
 * Purpose: The stored side of subagents without a Worker: a replaced sandbox resets every thread's place and queues each its own notice, a name is taken once, a long report is cut at 16 KB, and a delivery Pi left unconfirmed is tried again.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { WorkspaceId } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';

import { failure } from '../src/errors.ts';
import { addThread, admitMessage, readNotice, rebindWorkspace, requireSession } from '../src/thread-store.ts';
import { holdSlot, reporterTask, reportText, slotHeld } from '../src/tools/subagent-tasks.ts';
import { fakeSession, memoryStorage } from './fakes.ts';

const worker = (name: string, conversationId: string) => ({
  id: crypto.randomUUID(),
  kind: 'subagent' as const,
  name,
  parentThreadId: null,
  conversationId,
  title: null,
  cwd: `.cloud-swe/worktrees/${name}`,
  worktree: { repoPath: 'hello', path: `.cloud-swe/worktrees/${name}`, branch: `cloud-swe/${name}-1` },
  createdAt: new Date().toISOString(),
});

test('a replaced sandbox clears every thread’s place and queues one notice per thread', async () => {
  const session = fakeSession();
  const storage = memoryStorage(new Map([['session', session]]));
  // SAFETY: the fake answers every storage call these functions make.
  const tx: DurableObjectStorage = storage as never;
  const one = { ...worker('one', '5'), parentThreadId: session.id };
  assert.equal(await addThread(tx, one), true);
  assert.equal(
    await addThread(tx, { ...worker('one', '6'), parentThreadId: session.id }),
    false,
    'a name is taken once',
  );

  await rebindWorkspace(tx, WorkspaceId.parse(crypto.randomUUID()), 'replaced');
  const rebound = await requireSession(tx);
  assert.deepEqual(
    rebound.threads.map(({ cwd, worktree }) => ({ cwd, worktree })),
    [
      { cwd: null, worktree: null },
      { cwd: null, worktree: null },
    ],
  );
  assert.equal(await readNotice(tx, '1'), 'replaced');
  assert.equal(await readNotice(tx, '5'), 'replaced');

  // A worker's message takes its own notice and leaves the orchestrator's.
  const operation = MessageOperation.parse({
    request: { operationId: crypto.randomUUID(), mode: 'steer', text: 'go' },
    model: session.model,
    receipt: {
      operationId: crypto.randomUUID(),
      sessionId: session.id,
      conversationId: '5',
      runId: crypto.randomUUID(),
      action: 'submit_message',
      status: 'accepted',
      acceptedAt: new Date().toISOString(),
    },
    state: 'prepared',
    notice: 'replaced',
    source: 'agent',
  });

  await admitMessage(tx, operation);
  assert.equal(await readNotice(tx, '5'), undefined);
  assert.equal(await readNotice(tx, '1'), 'replaced');
});

test('a report is cut at 16 KB on a character boundary and says where the rest is', () => {
  assert.equal(reportText('a', 'short', null), '[subagent a answered]\nshort');

  const long = reportText('a', 'é'.repeat(10_000), '.cloud-swe/worktrees/a');
  const [, body = '', note = ''] = long.split('\n');
  assert.ok(new TextEncoder().encode(body).length <= 16 * 1024);
  assert.ok(!body.includes('�'));
  assert.match(note, /cut at 16 KB; ask a for the rest\. Its worktree is \.cloud-swe\/worktrees\/a\./);
});

// The reporter's document and deliver checkpoint, as far as an unconfirmed delivery touches them.
type Reported = { answers: string[]; awaiting?: { from: string; operationId: string }[] };

type Checkpoint = { phase: 'deliver'; attempt?: number };

test('a delivery Pi left unconfirmed keeps its working slot and is tried again under the same ID after a sleep', async () => {
  const session = fakeSession();
  // SAFETY: the fake answers every storage call the reporter makes.
  const storage: DurableObjectStorage = memoryStorage(new Map([['session', session]])) as never;
  const target = { ...worker('one', '5'), parentThreadId: session.id };
  await addThread(storage, target);

  const reported: Reported = { answers: [] };
  const admitted: string[] = [];
  const slept: { until: number; checkpoint: Checkpoint }[] = [];

  const host = {
    storage,
    admit: async (_conversationId: string, request: { operationId: string }) => {
      admitted.push(request.operationId);

      return failure(admitted.length > 2 ? 'input_queue_full' : 'message_unconfirmed');
    },
    settled: async () => undefined,
  };

  const runtime = {
    now: () => 1000,
    commit: async (change: (tx: { doc: () => Promise<Reported> }) => Promise<undefined>) => {
      await change({ doc: async () => reported });
    },
    sleepUntil: async (until: number, checkpoint: Checkpoint) => {
      slept.push({ until, checkpoint });
    },
  };

  // SAFETY: an unconfirmed delivery reaches only the host's admission and the runtime calls faked here.
  const { deliver } = reporterTask(host as never).definition.phases;
  const slot = holdSlot(storage, target.id);
  const input = { from: session.id, to: target.id, message: 'go', mode: 'steer', kind: 'task', slot } as const;

  const run = (checkpoint: Checkpoint) =>
    // SAFETY: the phase reads the task's ID, input and checkpoint only.
    deliver({ id: 7, input, state: { status: 'running', checkpoint } } as never, runtime as never, BG);

  await run({ phase: 'deliver' });
  assert.equal(slotHeld(storage, target.id), true, 'it still counts as work while it waits to try again');
  assert.deepEqual(reported.awaiting, [{ from: session.id, operationId: admitted[0] }]);
  assert.deepEqual(slept, [{ until: 6000, checkpoint: { phase: 'deliver', attempt: 1 } }]);

  await run({ phase: 'deliver', attempt: 1 });
  assert.equal(admitted[1], admitted[0]);
  assert.equal(reported.awaiting?.length, 1);
  assert.deepEqual(slept[1], { until: 11_000, checkpoint: { phase: 'deliver', attempt: 2 } });

  // Settled either way, here refused, it gives the slot back and nobody waits for it.
  await run({ phase: 'deliver', attempt: 2 });
  assert.equal(slotHeld(storage, target.id), false);
  assert.deepEqual(reported.awaiting, []);
  assert.equal(slept.length, 2);
});
