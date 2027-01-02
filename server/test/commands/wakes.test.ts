// What an agent is told of its commands, and what takes that back, a write at a time.

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { OperationId, RunId } from '@cloud-swe/protocol';
import { BACKGROUND_LIMITS } from '@cloud-swe/protocol/background';

import {
  isOpenRow,
  listBackground,
  readBackground,
  type Row,
  saveBackground,
  StoredBackgroundCommand,
} from '../../src/commands/background-store.ts';
import { endCommandsOfDeletedSandbox } from '../../src/commands/background.ts';
import { prepared, transition } from '../../src/commands/state.ts';
import { dismissCommands, heard, MAX_REMINDERS, nextWake, readBy, withWake } from '../../src/commands/wakes.ts';
import { Inputs } from '../../src/harness/inputs.ts';
import type { Sender } from '../../src/harness/said.ts';
import { arriving, take, waitsFor } from '../../src/harness/threads.ts';
import type { ToolHost } from '../../src/harness/tool-host.ts';
import { noThreads, storedSession, transcriptOf } from '../support/fakes.ts';

/** A chat with commands that are looked at by hand. */
function chat(t: TestContext) {
  const at = Date.UTC(2026, 0, 1);
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const store = storedSession();
  const { conversationId } = store.requireSession();
  const inputs = new Inputs(store.db, store.id, transcriptOf(store));
  const host = { env: { COMMAND_REMIND_MS: 1_800_000 }, store, threads: noThreads };
  const arrived = () => arriving(store.db, store.id);

  const add = (sender: Sender, hops = 0) =>
    inputs.add(conversationId, {
      operationId: OperationId.parse(crypto.randomUUID()),
      runId: RunId.parse(crypto.randomUUID()),
      mode: 'steer',
      ...sender,
      text: 'Words',
      attachments: [],
      hops,
    });

  const read = (id: string): Row => {
    const row = readBackground(store, id);
    assert.ok(row);

    return row;
  };

  return {
    host,
    store,
    add,
    arrived,
    read,
    hasSteer: () => inputs.hasSteer(conversationId),
    /** A message that the agent has read, `hops` steps from a person's. */
    hears: (hops: number) => inputs.place(add({ from: { kind: 'person' } }, hops), true),
    queued: () => inputs.queued(conversationId),
    /** What is on its way is taken in, and waits for the agent's next step. */
    deliver: () => {
      for (const delivery of arrived()) {
        assert.ok(take(store.db, delivery));
        add(delivery.said, delivery.hops);
      }
    },
    /** The agent takes its next step. */
    step: () => inputs.placeSteers(conversationId),
    starts: () => {
      const id = crypto.randomUUID();
      const now = new Date(at).toISOString();

      saveBackground(
        store,
        StoredBackgroundCommand.parse({
          id,
          command: 'make',
          cwd: '/',
          conversationId: String(conversationId),
          startedAt: now,
          record: prepared({ workspaceId: crypto.randomUUID(), operationId: id }, at),
          checkedAt: null,
          endedAt: null,
          handedOver: true,
          wakeAt: nextWake(host),
          reader: null,
        }),
      );

      return id;
    },
    ends: (id: string) => {
      const row = read(id);
      const record = transition(row.record, { kind: 'sandbox_deleted' });
      store.transaction(() =>
        saveBackground(store, withWake(host, { ...row, record, endedAt: '2026-01-01T00:00:01.000Z' })),
      );
    },
    /** Half an hour goes by. */
    reminds: (id: string) => {
      const due = { ...read(id), wakeAt: new Date(0).toISOString() };
      const next = withWake(host, due);
      saveBackground(store, next);

      return next.wakeAt !== due.wakeAt;
    },
  };
}

test('what an agent is told of its own command is no step away from a person, however often it comes', (t) => {
  const rig = chat(t);
  rig.hears(3);

  for (let count = 0; count < 5; count++) {
    const id = rig.starts();

    for (const tell of [() => rig.reminds(id), () => rig.ends(id)]) {
      tell();
      assert.equal(rig.arrived()[0]?.hops, 3);
      rig.deliver();
      rig.step();
    }
  }

  // Nor is it a new beginning: written before another chat's message, and read after it.
  const other = chat(t);
  other.ends(other.starts());
  other.hears(7);
  other.deliver();
  other.step();
  other.ends(other.starts());
  assert.equal(other.arrived()[0]?.hops, 7);
});

/** A command the agent was reminded of as often as it may be. */
function remindedOut(rig: ReturnType<typeof chat>) {
  const id = rig.starts();
  while (rig.reminds(id)) rig.deliver();
  rig.step();

  return id;
}

test('a command that still runs after a day is let go, which the agent is told once', (t) => {
  const rig = chat(t);
  const id = remindedOut(rig);
  const { startedAt, ...row } = rig.read(id);
  saveBackground(rig.store, { ...row, startedAt: new Date(Date.parse(startedAt) - 24 * 3_600_000).toISOString() });
  const shown = rig.read(id);

  assert.equal(rig.reminds(id), true);
  // Also when a call that began before answers that the command still runs.
  heard(rig.host, shown);
  assert.match(rig.arrived()[0]?.said.after ?? '', /You are not woken for it again/);
  rig.deliver();
  rig.step();
  assert.deepEqual([rig.read(id).wakeAt, waitsFor(rig.store.db, rig.store.id)], [null, undefined]);
  rig.ends(id);
  assert.deepEqual(rig.arrived(), []);
});

test('a command that hangs reminds the agent 20 times at most, and its end is told all the same', (t) => {
  for (const isDelivered of [true, false]) {
    const rig = chat(t);
    const id = rig.starts();
    let reminders = 0;

    while (rig.reminds(id)) {
      reminders++;
      assert.ok(reminders <= MAX_REMINDERS);
      const [told] = rig.arrived();
      assert.equal(told?.said.after?.includes('not reminded of it again'), reminders === MAX_REMINDERS);

      if (!isDelivered) continue;
      rig.deliver();
      rig.step();
    }

    assert.equal(reminders, MAX_REMINDERS);
    // The chat still waits for it, so its sandbox stays awake.
    assert.equal(waitsFor(rig.store.db, rig.store.id), 'command');
    rig.ends(id);
    const [end, ...others] = rig.arrived();
    assert.match(end?.said.before ?? '', /: lost: /);
    assert.deepEqual([others, rig.read(id).wakeAt], [[], null]);
    // Each command has its own.
    assert.equal(rig.reminds(rig.starts()), true);
  }
});

test('an end that a call has read is told by no message, whether that is on its way or waits in the queue', (t) => {
  for (const isQueued of [false, true]) {
    const rig = chat(t);
    const id = rig.starts();
    rig.ends(id);
    if (isQueued) rig.deliver();
    heard(rig.host, rig.read(id));
    assert.deepEqual([rig.arrived(), rig.queued(), waitsFor(rig.store.db, rig.store.id)], [[], [], undefined]);
  }
});

test('an end that comes just after a call read the output is still told', (t) => {
  const rig = chat(t);
  const id = rig.starts();
  const shown = rig.read(id);
  rig.ends(id);
  heard(rig.host, shown);
  assert.equal(rig.arrived().length, 1);
});

test('what is on its way about a command waits for the call that reads it', (t) => {
  const rig = chat(t);
  const id = rig.starts();
  rig.ends(id);
  assert.equal(rig.arrived()[0]?.isAwaited, false);
  readBy(rig.host, id, { entryId: 1, callId: 'call' });
  assert.equal(rig.arrived()[0]?.isAwaited, true);
});

test('a stop takes back an end that is on its way', (t) => {
  const rig = chat(t);
  const id = rig.starts();
  rig.ends(id);
  assert.deepEqual(dismissCommands(rig.host, { stops: true }), [id]);
  assert.deepEqual(rig.arrived(), []);
  assert.equal(listBackground(rig.store).filter(isOpenRow).length, 0);
});

test('a command stays in the list until its end has been told, however many ended with it', (t) => {
  const rig = chat(t);
  const ids = Array.from({ length: BACKGROUND_LIMITS.ended + 5 }, rig.starts);
  const host = rig.host as unknown as ToolHost;
  endCommandsOfDeletedSandbox(host, undefined);
  assert.equal(rig.arrived().length, ids.length);
  assert.equal(listBackground(rig.store).length, ids.length);

  rig.deliver();
  t.mock.timers.tick(1);
  rig.starts();
  endCommandsOfDeletedSandbox(host, undefined);
  assert.equal(listBackground(rig.store).length, BACKGROUND_LIMITS.ended);
});

test('a deleted sandbox ends the commands in it, and none in the one that took its place', (t) => {
  const rig = chat(t);
  const [old, next] = [rig.starts(), rig.starts()];
  const { workspaceId } = rig.read(old).record.identity;
  endCommandsOfDeletedSandbox(rig.host as unknown as ToolHost, workspaceId);
  assert.deepEqual(
    [old, next].map((id) => rig.read(id).record.kind),
    ['lost', 'prepared'],
  );
});

test("a message of the person's ends a wait, and what an agent or the server sent does not", (t) => {
  const rig = chat(t);
  const session = { sessionId: rig.store.requireSession().id, title: null };
  rig.add({ from: { kind: 'message', ...session } });
  rig.add({ from: { kind: 'report', ...session, state: 'completed' } });
  rig.ends(rig.starts());
  rig.deliver();
  assert.equal(rig.hasSteer(), false);
  rig.add({ from: { kind: 'person' } });
  assert.equal(rig.hasSteer(), true);
});
