/**
 * Path: server/test/subagent-records.test.ts
 * Used by: pnpm test.
 * Purpose: The stored side of subagents without a Worker: a replaced sandbox resets every thread's place and queues each its own notice, a name is taken once, and a long report is cut at 16 KB.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { WorkspaceId } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';

import { addThread, admitMessage, readNotice, rebindWorkspace, requireSession } from '../src/thread-store.ts';
import { reportText } from '../src/tools/subagent-tasks.ts';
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
