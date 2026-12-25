import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { Entry, HISTORY_PAGE_LIMIT, LiveState, Session, SessionEvent, Snapshot } from '@cloud-swe/protocol';

import { callKey, type Entry as StoredEntry } from '../../src/harness/entries.ts';
import { resumed, type Sent, step } from '../../src/sessions/events.ts';
import type { ConversationState } from '../../src/sessions/transcript.ts';

const session = Session.parse(
  JSON.parse(readFileSync(new URL('../../../protocol/fixtures/Session.json', import.meta.url), 'utf8')),
);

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

/** The frame's events, with each `id:` line. */
function events(frame: string) {
  return frame
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n');
      const data = lines.find((line) => line.startsWith('data: ')) ?? '';

      return {
        event: SessionEvent.parse(JSON.parse(data.slice(6))),
        id: lines.find((line) => line.startsWith('id:'))?.replace(/^id: ?/, ''),
      };
    });
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => note(from + index));

const kinds = (frame: string) => events(frame).map(({ event }) => event.kind);

test('a connection starts with a snapshot, then sends only what changed', () => {
  const start = step(undefined, state(range(1, 3)), true);
  assert.deepEqual(
    events(start.frame).map(({ event, id }) => [event.kind, id]),
    [['snapshot', '3']],
  );

  // Nothing changed and no heartbeat: nothing to send.
  assert.equal(step(start.sent, state(range(1, 3)), false).frame, '');

  // Two bursts committed between frames: one entries event after the last ID sent.
  const next = step(start.sent, state(range(1, 6)), false);
  const [entries] = events(next.frame);
  assert.equal(entries?.event.kind === 'entries' && entries.event.after, '3');
  assert.deepEqual(entries?.event.kind === 'entries' && entries.event.entries.map((entry) => entry.id), [
    '4',
    '5',
    '6',
  ]);
  assert.equal(entries?.id, '6');

  const beat = step(next.sent, state(range(1, 6)), true);
  assert.deepEqual(
    events(beat.frame).map(({ event, id }) => [event.kind, id]),
    [['session', undefined]],
  );

  const streaming = LiveState.parse({
    ...live,
    message: { createdAt: session.createdAt, content: [{ kind: 'text', text: 'hi' }] },
  });

  assert.deepEqual(kinds(step(beat.sent, state(range(1, 6), {}, streaming), false).frame), ['live']);

  // The session comes last, so a run never shows as ended before its last entry.
  assert.deepEqual(kinds(step(beat.sent, state(range(1, 7), {}, streaming), true).frame), [
    'entries',
    'live',
    'session',
  ]);
});

test('an empty conversation sends an empty id, and entries after it start with no after', () => {
  const start = step(undefined, state([]), true);
  assert.deepEqual(
    events(start.frame).map(({ id }) => id),
    [''],
  );
  const [entries] = events(step(start.sent, state(range(1, 2)), false).frame);
  assert.equal(entries?.event.kind === 'entries' && entries.event.after, null);
});

test('IDs may skip, and more than a page of new entries resets', () => {
  const start = step(undefined, state(range(1, 5)), true);

  // Another chat's entries have the IDs between.
  const skipped = [...range(1, 5), note(9)];
  const next = step(start.sent, state(skipped), false);
  const [entries] = events(next.frame);
  assert.deepEqual(entries?.event.kind === 'entries' && entries.event.entries.map((entry) => entry.id), ['9']);
  assert.equal(entries?.id, '9');
  assert.deepEqual(kinds(step(next.sent, state([...skipped, note(10)]), false).frame), ['entries']);

  // More than one entries event can carry.
  assert.deepEqual(kinds(step(start.sent, state(range(1, 6 + HISTORY_PAGE_LIMIT)), false).frame), ['snapshot']);
});

test('a committed entry whose remote outcome changed is sent again, only if the client holds it', () => {
  const held = [...range(1, 2), result(3, 'a'), note(4), result(5, 'b')];
  const start = step(undefined, state(held, { a: 'uncertain' }), true);
  const resolved = step(start.sent, state(held, {}), false);
  const [entries] = events(resolved.frame);
  assert.equal(entries?.event.kind, 'entries');

  if (entries?.event.kind === 'entries') {
    assert.equal(entries.event.after, '5');
    assert.deepEqual(
      entries.event.entries.map((entry) => entry.id),
      ['3'],
    );
  }

  assert.equal(entries?.id, '5');
  // A change to an entry not yet sent goes out with it as new; one older than the client's tail is history's.
  const old: Sent = { ...resolved.sent, floor: 4 };
  assert.equal(step(old, state(held, { a: 'uncertain again' }), false).frame, '');
});

test('a resumed client gets session, the entries after its cursor, and live, or a snapshot', () => {
  const held = range(1, 10);
  assert.deepEqual(kinds(step(resumed(state(held), 7), state(held), true).frame), ['session', 'entries', 'live']);
  assert.deepEqual(kinds(step(resumed(state(held), 10), state(held), true).frame), ['session', 'live']);
  assert.deepEqual(kinds(step(resumed(state(held), 11), state(held), true).frame), ['snapshot']);

  const long = range(1, 1 + HISTORY_PAGE_LIMIT);
  assert.deepEqual(kinds(step(resumed(state(long), 1), state(long), true).frame), ['session', 'entries', 'live']);
  const longer = range(1, 2 + HISTORY_PAGE_LIMIT);
  assert.deepEqual(kinds(step(resumed(state(longer), 1), state(longer), true).frame), ['snapshot']);
});
