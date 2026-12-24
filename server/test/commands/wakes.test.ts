// What an agent is told of its commands, and what takes that back, a write at a time.

import assert from 'node:assert/strict';
import test from 'node:test';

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
import { dismissCommands, heard, nextWake, readBy, withWake } from '../../src/commands/wakes.ts';
import { Inputs } from '../../src/harness/inputs.ts';
import type { Sender } from '../../src/harness/said.ts';
import { arriving, MAX_HOPS, take, waitsFor, wakeHops } from '../../src/harness/threads.ts';
import type { ToolHost } from '../../src/harness/tool-host.ts';
import { noThreads, storedSession, transcriptOf } from '../support/fakes.ts';

/** A chat with commands that are looked at by hand. */
function chat() {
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
      notice: null,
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
      const now = new Date().toISOString();

      saveBackground(
        store,
        StoredBackgroundCommand.parse({
          id,
          command: 'make',
          cwd: '/',
          conversationId: String(conversationId),
          startedAt: now,
          record: prepared({ workspaceId: crypto.randomUUID(), operationId: id }, Date.now()),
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
        saveBackground(store, withWake(host, { ...row, record, endedAt: new Date().toISOString() })),
      );
    },
    /** Half an hour goes by. */
    reminds: (id: string) => {
      const row = read(id);
      if (row.wakeAt === null) return false;
      const due = { ...row, wakeAt: new Date(0).toISOString() };
      store.transaction(() => saveBackground(store, withWake(host, due)));

      return true;
    },
  };
}

test("the end of an agent's own command is no step away from a person, however often it comes", () => {
  const rig = chat();
  rig.hears(3);

  for (let count = 0; count < MAX_HOPS + 5; count++) {
    rig.ends(rig.starts());
    assert.equal(rig.arrived()[0]?.hops, 3);
    rig.deliver();
    rig.step();
  }

  assert.equal(wakeHops(rig.store.db, rig.store.id), 3);

  // Nor is it a new beginning: written before another chat's message, and read after it.
  const other = chat();
  other.ends(other.starts());
  other.hears(7);
  other.deliver();
  other.step();
  assert.equal(wakeHops(other.store.db, other.store.id), 7);
});

test('a command that hangs reminds the agent 20 times at most, also while nothing can be delivered', () => {
  for (const isDelivered of [true, false]) {
    const rig = chat();
    const id = rig.starts();
    let reminders = 0;

    while (rig.reminds(id)) {
      reminders++;
      assert.ok(reminders <= MAX_HOPS);
      assert.equal(rig.arrived().length, 1);

      if (!isDelivered) continue;
      rig.deliver();
      rig.step();
    }

    assert.equal(reminders, MAX_HOPS);
  }
});

test('a wake that was promised is kept when the agent reads the command at the last step', () => {
  const rig = chat();
  const id = rig.starts();
  rig.hears(MAX_HOPS);
  assert.equal(nextWake(rig.host), null);
  heard(rig.host, rig.read(id));
  assert.notEqual(rig.read(id).wakeAt, null);
  rig.ends(id);
  assert.equal(rig.arrived().length, 1);
});

test('an end that a call has read is told by no message, whether that is on its way or waits in the queue', () => {
  for (const isQueued of [false, true]) {
    const rig = chat();
    const id = rig.starts();
    rig.ends(id);
    if (isQueued) rig.deliver();
    heard(rig.host, rig.read(id));
    assert.deepEqual([rig.arrived(), rig.queued(), waitsFor(rig.store.db, rig.store.id)], [[], [], undefined]);
  }
});

test('an end that comes just after a call read the output is still told', () => {
  const rig = chat();
  const id = rig.starts();
  const shown = rig.read(id);
  rig.ends(id);
  heard(rig.host, shown);
  assert.equal(rig.arrived().length, 1);
});

test('what is on its way about a command waits for the call that reads it', () => {
  const rig = chat();
  const id = rig.starts();
  rig.ends(id);
  assert.equal(rig.arrived()[0]?.isAwaited, false);
  readBy(rig.host, id, { entryId: 1, callId: 'call' });
  assert.equal(rig.arrived()[0]?.isAwaited, true);
});

test('a stop takes back an end that is on its way', () => {
  const rig = chat();
  const id = rig.starts();
  rig.ends(id);
  assert.deepEqual(dismissCommands(rig.host, { stops: true }), [id]);
  assert.deepEqual(rig.arrived(), []);
  assert.equal(listBackground(rig.store).filter(isOpenRow).length, 0);
});

test('a command stays in the list until its end has been told, however many ended with it', () => {
  const rig = chat();
  const ids = Array.from({ length: BACKGROUND_LIMITS.ended + 5 }, rig.starts);
  const host = rig.host as unknown as ToolHost;
  endCommandsOfDeletedSandbox(host);
  assert.equal(rig.arrived().length, ids.length);
  assert.equal(listBackground(rig.store).length, ids.length);

  rig.deliver();
  rig.starts();
  endCommandsOfDeletedSandbox(host);
  assert.equal(listBackground(rig.store).length, BACKGROUND_LIMITS.ended);
});

test("a message of the person's ends a wait, and what an agent or the server sent does not", () => {
  const rig = chat();
  const session = { sessionId: rig.store.requireSession().id, title: null };
  rig.add({ from: { kind: 'message', ...session } });
  rig.add({ from: { kind: 'report', ...session, state: 'completed' } });
  rig.ends(rig.starts());
  rig.deliver();
  assert.equal(rig.hasSteer(), false);
  rig.add({ from: { kind: 'person' } });
  assert.equal(rig.hasSteer(), true);
});
