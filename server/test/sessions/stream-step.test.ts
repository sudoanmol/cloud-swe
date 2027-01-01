import assert from 'node:assert/strict';
import test from 'node:test';

import { Entry, HISTORY_PAGE_LIMIT, LiveState, Session, type SessionEvent, Snapshot } from '@cloud-swe/protocol';

import { callKey, type Entry as StoredEntry } from '../../src/harness/entries.ts';
import { resumed, type Sent, step } from '../../src/sessions/events.ts';
import type { ConversationState } from '../../src/sessions/transcript.ts';

const session = Session.parse({
  id: '0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c',
  title: 'Fix the login bug',
  activeConversationId: '1',
  model: { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' },
  workspace: { id: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', state: 'running' },
  environment: null,
  run: { kind: 'idle' },
  compacting: false,
  pending: [],
  repos: [],
  questions: [],
  secretRequests: [],
  backgroundCommands: [],
  context: { tokens: 0, limit: 400_000, compactions: 0 },
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  settledAt: null,
  createdAt: '2026-11-16T09:30:00.000Z',
  updatedAt: '2026-11-16T09:31:00.000Z',
});

const live = LiveState.parse({ message: null, tools: [], toolsTruncated: false });

const note = (id: number): StoredEntry => ({
  id,
  createdAt: session.createdAt,
  kind: 'notice',
  notice: { text: 'test', source: 'test' },
});

/** The result of the call `callId`, made by entry 1. */
const result = (id: number, callId: string): StoredEntry => ({
  id,
  createdAt: session.createdAt,
  kind: 'tool_result',
  call: { entryId: 1, callId },
  result: { toolName: 'bash', content: [], isError: false, diagnostics: [] },
});

/** A frame over these entries. `remote` holds the calls whose command can't be accounted for. */
function state(entries: StoredEntry[], remote: Record<string, string> = {}, current = live): ConversationState {
  const project = (chosen: readonly StoredEntry[]) =>
    chosen.map(({ id, createdAt }) => Entry.parse({ id: String(id), createdAt, kind: 'notice' }));

  return {
    entries,
    session,
    live: current,
    remote: new Map(
      Object.entries(remote).map(([callId, outcome]) => [callKey({ entryId: 1, callId }), outcome] as const),
    ),
    project,
    snapshot: () =>
      Snapshot.parse({
        conversationId: '1',
        session,
        history: { entries: project(entries.slice(-HISTORY_PAGE_LIMIT)), nextCursor: null },
        live: current,
      }),
  };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => note(from + index));

const kinds = (events: readonly SessionEvent[]) => events.map(({ kind }) => kind);
/** The first event, which has to be one of entries. */
function entriesIn([event]: readonly SessionEvent[]) {
  assert.ok(event?.kind === 'entries');

  return { after: event.after, ids: event.entries.map(({ id }) => id) };
}

test('a client starts with a snapshot, then gets only what changed', () => {
  const start = step(undefined, state(range(1, 3)));
  assert.deepEqual(kinds(start.events), ['snapshot']);

  // Nothing changed: nothing to send.
  assert.deepEqual(step(start.sent, state(range(1, 3))).events, []);

  // Two bursts committed between frames: one entries event after the last ID sent.
  const next = step(start.sent, state(range(1, 6)));
  assert.deepEqual(entriesIn(next.events), { after: '3', ids: ['4', '5', '6'] });

  const streaming = LiveState.parse({
    ...live,
    message: { createdAt: session.createdAt, content: [{ kind: 'text', text: 'hi' }] },
  });

  assert.deepEqual(kinds(step(next.sent, state(range(1, 6), {}, streaming)).events), ['live']);

  // The session comes last, so a run never shows as ended before its last entry.
  const ended = { ...state(range(1, 7), {}, streaming), session: { ...session, title: 'Done' } };
  assert.deepEqual(kinds(step(next.sent, ended).events), ['entries', 'live', 'session']);
});

test('entries after an empty conversation start with no after', () => {
  const start = step(undefined, state([]));
  assert.equal(entriesIn(step(start.sent, state(range(1, 2))).events).after, null);
});

test('IDs may skip, and more than a page of new entries resets', () => {
  const start = step(undefined, state(range(1, 5)));

  // Another chat's entries have the IDs between.
  const skipped = [...range(1, 5), note(9)];
  const next = step(start.sent, state(skipped));
  assert.deepEqual(entriesIn(next.events), { after: '5', ids: ['9'] });
  assert.deepEqual(entriesIn(step(next.sent, state([...skipped, note(10)])).events), { after: '9', ids: ['10'] });

  // More than one entries event can carry.
  assert.deepEqual(kinds(step(start.sent, state(range(1, 6 + HISTORY_PAGE_LIMIT))).events), ['snapshot']);
});

test('a committed entry whose remote outcome changed is sent again, only if the client holds it', () => {
  const held = [...range(1, 2), result(3, 'a'), note(4), result(5, 'b')];
  const start = step(undefined, state(held, { a: 'uncertain' }));
  const resolved = step(start.sent, state(held, {}));
  assert.deepEqual(entriesIn(resolved.events), { after: '5', ids: ['3'] });
  // A change to an entry not yet sent goes out with it as new; one older than the client's tail is history's.
  const old: Sent = { ...resolved.sent, floor: 4 };
  assert.deepEqual(step(old, state(held, { a: 'uncertain again' })).events, []);
});

test('a client that comes back gets the entries after its cursor, live and the session, or a snapshot', () => {
  const held = range(1, 10);
  const back = (entries: StoredEntry[], after: number) =>
    kinds(step(resumed(state(entries), after), state(entries)).events);

  assert.deepEqual(back(held, 7), ['entries', 'live', 'session']);
  assert.deepEqual(back(held, 10), ['live', 'session']);
  assert.deepEqual(back(held, 11), ['snapshot']);
  assert.deepEqual(back(range(1, 1 + HISTORY_PAGE_LIMIT), 1), ['entries', 'live', 'session']);
  assert.deepEqual(back(range(1, 2 + HISTORY_PAGE_LIMIT), 1), ['snapshot']);
});
