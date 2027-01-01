import assert from 'node:assert/strict';
import test from 'node:test';

import { applyConversation, applySessions, resumeAfter } from '../src/apply.ts';
import { type Entry, type SessionEvent, SessionSummary, Snapshot } from '../src/index.ts';
import { SessionsEvent } from '../src/live.ts';

const time = (minute: number) => `2026-12-30T10:${String(minute).padStart(2, '0')}:00.000Z`;
const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;

const row = (number: number, minute: number, changed: object = {}) =>
  SessionSummary.parse({
    id: uuid(number),
    parentId: null,
    title: null,
    preview: null,
    run: { kind: 'idle' },
    openRequests: 0,
    activeConversationId: '1',
    baseRepo: null,
    settledAt: null,
    createdAt: time(0),
    updatedAt: time(minute),
    ...changed,
  });

const changes = (changed: SessionSummary[], removed: string[] = []) =>
  SessionsEvent.parse({ kind: 'changes', changed, removed });

const numbers = (held: ReturnType<typeof applySessions>) => held?.sessions.map(({ id }) => Number(id.slice(-12)));

test('the list keeps its order, drops what left it, and never shows a row from below the page it holds', () => {
  assert.equal(applySessions(undefined, changes([row(1, 1)])), undefined, 'nothing to change yet');
  const page = SessionsEvent.parse({ kind: 'snapshot', sessions: [row(3, 30), row(2, 20)], nextCursor: 'more' });
  const start = applySessions(undefined, page);
  assert.deepEqual(numbers(start), [3, 2]);

  // The last row moves up; where the page ended stays.
  const moved = applySessions(start, changes([row(2, 40)]));
  assert.deepEqual(numbers(moved), [2, 3]);
  assert.deepEqual(numbers(applySessions(moved, changes([row(1, 10)]))), [2, 3], 'on a page not loaded yet');
  assert.deepEqual(numbers(applySessions(moved, changes([row(1, 25)]))), [2, 3, 1]);

  const settled = changes([row(3, 30, { settledAt: time(50) })]);
  assert.deepEqual(numbers(applySessions(moved, settled)), [2]);
  assert.deepEqual(numbers(applySessions(moved, changes([], [uuid(2)]))), [3]);
  // Rows of one time are in the order of the server's list.
  assert.deepEqual(numbers(applySessions(moved, changes([row(4, 30)]))), [2, 4, 3]);

  const whole = SessionsEvent.parse({ kind: 'snapshot', sessions: [row(3, 30)], nextCursor: null });
  assert.deepEqual(numbers(applySessions(applySessions(moved, whole), changes([row(1, 1)]))), [3, 1]);
});

const notice = (id: string): Entry =>
  Snapshot.shape.history.shape.entries.element.parse({ id, createdAt: time(1), kind: 'notice' });

const tool = (id: string, kind: 'uncertain' | 'succeeded') =>
  Snapshot.shape.history.shape.entries.element.parse({
    id,
    createdAt: time(1),
    kind: 'tool',
    toolCallId: 'call',
    name: 'bash',
    arguments: null,
    outcome: kind === 'uncertain' ? { kind, operationId: uuid(9), reason: 'lost' } : { kind, output: '' },
  });

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const snapshot = (entries: Entry[], nextCursor: string | null = null) =>
  Snapshot.parse({
    conversationId: '1',
    session: {
      id: uuid(1),
      title: null,
      activeConversationId: '1',
      model: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
      workspace: { id: uuid(2), state: 'running' },
      environment: null,
      run: { kind: 'idle' },
      compacting: false,
      pending: [],
      repos: [],
      questions: [],
      secretRequests: [],
      backgroundCommands: [],
      usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } },
      context: { tokens: 0, limit: 400_000, compactions: 0 },
      settledAt: null,
      createdAt: time(0),
      updatedAt: time(0),
    },
    history: { entries, nextCursor },
    live: { message: null, tools: [], toolsTruncated: false },
  });

const ids = (held: Snapshot | undefined) => held?.history.entries.map(({ id }) => String(id));

test('entries follow the newest one held, or the client missed something', () => {
  const start = snapshot([notice('1'), tool('2', 'uncertain')]);
  const after = start.history.entries[1]?.id ?? null;
  const next: SessionEvent = { kind: 'entries', after, entries: [tool('2', 'succeeded'), notice('3')] };
  const held = applyConversation(start, next);
  assert.deepEqual(ids(held), ['1', '2', '3']);
  assert.deepEqual(held?.history.entries[1], tool('2', 'succeeded'), 'one that is held is replaced');
  assert.equal(applyConversation(held, next), undefined, 'it holds a newer one than the event follows');
  assert.equal(applyConversation(undefined, next), undefined);

  assert.equal(resumeAfter(held), '3');
  assert.equal(resumeAfter(start), undefined, 'an uncertain call may have resolved meanwhile');
  assert.equal(resumeAfter(undefined), undefined);
});

test('a snapshot keeps the older pages it joins on to, and replaces what it does not', () => {
  const older = snapshot([notice('1'), notice('2'), notice('3')], 'older');
  const joined = applyConversation(older, { kind: 'snapshot', snapshot: snapshot([notice('3'), notice('4')], 'at-3') });
  assert.deepEqual(ids(joined), ['1', '2', '3', '4']);
  assert.equal(joined?.history.nextCursor, 'older');

  const far = applyConversation(older, { kind: 'snapshot', snapshot: snapshot([notice('9')], 'at-9') });
  assert.deepEqual(ids(far), ['9']);
  assert.equal(far?.history.nextCursor, 'at-9');
});
