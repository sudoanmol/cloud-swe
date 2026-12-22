/**
 * Path: server/test/delta-stream.test.ts
 * Used by: bun run test.
 * Purpose: Over a real SSE connection, the stream sends a snapshot and then only changes that rebuild it, resumes by entry ID, resets with a snapshot, follows a rewind to the new conversation, and reads sandbox state only on the heartbeat.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Entry, Snapshot } from '@cloud-swe/protocol';

import { type Held, sessionEvents } from './event-stream.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer, streamedAnswer } from './model-answer.ts';
import { headers, model, waitFor } from './rig.ts';
import { commandIdentity, commandProgress } from './sandbox-reader.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

type Stream = Awaited<ReturnType<typeof sessionEvents>>;

/** Reads events until what the client built from them equals the server's own snapshot, failing after 10 s. */
const converge = (stream: Stream, server: () => Promise<Snapshot>) => stream.converge(server);

/** Connects to a conversation's events, resuming with a `Last-Event-ID` header and/or a `?after=` query. */
function connect(rig: Rig, sessionId: string, options: { header?: string; after?: string; held?: Held; cid?: string }) {
  const url = new URL(rig.conversation(sessionId, options.cid) + '/events', rig.base());

  if (options.after !== undefined) url.searchParams.set('after', options.after);

  return sessionEvents(
    url,
    options.header === undefined ? headers : { ...headers, 'Last-Event-ID': options.header },
    options.held,
  );
}

async function firstKinds(stream: Stream, count: number) {
  const kinds: string[] = [];

  for (let index = 0; index < count; index++) kinds.push((await stream.read()).event.kind);
  await stream.close();

  return kinds;
}

/** How often the sandbox's provider was asked for its state. */
const stateReads = (rig: Rig, workspaceId: string) =>
  rig.requests('GET', new RegExp(`^/workspaces/${workspaceId}$`)).length;

test(
  'a snapshot, deltas, resume by entry ID, and rewind follow rebuild the server snapshot',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    try {
      const session = await rig.create();
      const stream = await connect(rig, session.id, {});
      const first = await stream.read();
      assert.equal(first.event.kind, 'snapshot');
      assert.notEqual(first.id, undefined, 'the snapshot sets an SSE id');

      await rig.accepted(await rig.send(session.id, 'Run a command', undefined, rig.bash('printf delta-output')));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      const expected = await converge(stream, () => rig.snapshot(session.id));
      await stream.close();

      const later = stream.received.slice(1).map(({ event }) => event.kind);
      assert.deepEqual([...new Set(later)].sort(), ['entries', 'live', 'session'], 'no second snapshot');

      for (const { event, id } of stream.received) {
        assert.equal(
          id !== undefined,
          event.kind === 'snapshot' || event.kind === 'entries',
          `${event.kind} id: ${id}`,
        );
      }

      const ids: string[] = expected.history.entries.map((entry) => entry.id);
      const [mid, newest] = [ids[1], ids.at(-1)];
      assert.ok(mid && newest && ids.length >= 4, `entries ${ids.join(',')}`);

      const upTo = (id: string): Held => ({
        snapshot: {
          ...expected,
          history: { ...expected.history, entries: expected.history.entries.slice(0, ids.indexOf(id) + 1) },
        },
        lastId: id,
      });

      // Mid-transcript: session, the entries after it, live; the client then holds exactly the server's snapshot.
      for (const options of [{ header: mid }, { after: mid }]) {
        const resumed = await connect(rig, session.id, { ...options, held: upTo(mid) });
        const events = [await resumed.read(), await resumed.read(), await resumed.read()];
        await resumed.close();
        assert.deepEqual(
          events.map(({ event }) => event.kind),
          ['session', 'entries', 'live'],
        );
        assert.equal(events[1]?.id, newest);
        assert.deepEqual(events[2]?.state, expected);
      }

      // Header wins over query; invalid query fails 400; another conversation's entry resets.
      assert.deepEqual(
        await firstKinds(await connect(rig, session.id, { header: newest, after: mid, held: upTo(newest) }), 2),
        ['session', 'live'],
      );
      assert.equal((await rig.api(rig.conversation(session.id) + '/events?after=')).status, 400);

      // Rewind: old stream announces the new activeConversationId without resetting, and fork resumes cleanly.
      const second = await rig.create();
      await rig.accepted(await rig.send(second.id, 'Keep this'));
      assert.equal((await rig.settled(second.id)).run.kind, 'completed');
      await rig.accepted(await rig.send(second.id, 'Cut this', undefined, rig.bash('printf cut-output')));
      assert.equal((await rig.settled(second.id)).run.kind, 'completed');

      const watching = await connect(rig, second.id, {});
      const old = await converge(watching, () => rig.snapshot(second.id));

      const cut = old.history.entries.findIndex(
        (entry) =>
          entry.kind === 'message' &&
          entry.role === 'user' &&
          entry.content.some((block) => block.kind === 'text' && block.text === 'Cut this'),
      );

      const kept = old.history.entries.slice(0, cut);
      const [cutEntry, newestKept] = [old.history.entries[cut], kept.at(-1)];
      assert.ok(cutEntry && newestKept);

      const fork = (await rig.rewind(second.id, cutEntry.id)).conversationId;
      const moved = await watching.until((state) => state.session.activeConversationId !== old.conversationId);
      await watching.close();
      assert.equal(moved.session.activeConversationId, fork);
      assert.equal(watching.received.at(-1)?.event.kind, 'session');
      assert.equal(watching.received.filter(({ event }) => event.kind === 'snapshot').length, 1);
      assert.deepEqual(moved.history, old.history);

      // A cursor cut out by the rewind resets to a snapshot on the fork.
      assert.deepEqual(await firstKinds(await connect(rig, second.id, { cid: fork, header: cutEntry.id }), 1), [
        'snapshot',
      ]);

      // Or the client drops what it holds from the cut on and resumes after the entry above it, with no snapshot.
      const held: Held = {
        snapshot: { ...moved, conversationId: fork, history: { ...moved.history, entries: kept } },
        lastId: newestKept.id,
      };

      const resumed = await connect(rig, second.id, { cid: fork, after: newestKept.id, held });
      const forkExpected = await converge(resumed, () => rig.snapshot(second.id, fork));
      assert.ok(forkExpected.history.entries.length > kept.length, 'the fork has the notice entry');

      await rig.accepted(await rig.send(second.id, 'After the cut', undefined, undefined, fork));
      assert.equal((await rig.settled(second.id)).run.kind, 'completed');
      await converge(resumed, () => rig.snapshot(second.id, fork));
      await resumed.close();
      assert.equal(resumed.received[0]?.event.kind, 'session');
      assert.equal(resumed.received.filter(({ event }) => event.kind === 'snapshot').length, 0);
    } finally {
      await rig.close();
    }
  },
);

test('compaction adds its marker to the stream and takes nothing away', { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig();

  rig.setAnswer((body) =>
    modelAnswer(model.id, [], { text: body.includes('context summarization assistant') ? 'SUMMARY' : 'ok' }),
  );

  try {
    const session = await rig.create();

    for (const label of ['one', 'two', 'three']) {
      await rig.accepted(await rig.send(session.id, `${label} ` + 'lorem '.repeat(10_000)));
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
    }

    const stream = await connect(rig, session.id, {});
    assert.equal((await stream.read()).event.kind, 'snapshot');
    const compacted = await rig.api(rig.conversation(session.id) + '/compact', { instructions: 'Keep it short' });
    assert.equal(compacted.status, 202);

    const deadline = Date.now() + 10_000;
    const isMarker = (entry: Entry) => entry.kind === 'native' && entry.nativeKind === 'pi.compaction';
    let marked;

    while (!marked) {
      const { event } = await stream.readBefore(deadline, "the compaction's marker");
      marked = event.kind === 'entries' && event.entries.some(isMarker);
    }

    await converge(stream, () => rig.snapshot(session.id));
    assert.equal(stream.received.filter(({ event }) => event.kind === 'snapshot').length, 1, 'no reset');
    const { entries } = (await rig.snapshot(session.id)).history;
    assert.equal(entries.filter((entry) => entry.kind === 'message').length, 6);
    assert.equal(entries.findIndex(isMarker), entries.length - 1);
    await stream.close();
  } finally {
    await rig.close();
  }
});

test(
  'a committed tool entry whose remote outcome resolves is sent again with its ID',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ COMMAND_RECONCILE_MS: '500' });
    let stopWrites = false;
    let identity: ReturnType<typeof commandIdentity> | undefined;

    // The stop marker can't be written, so the cancelled command stays open and its committed result is uncertain.
    rig.setIntercept(({ path, body }) => {
      if (path.endsWith('/commands')) identity = commandIdentity(body);

      return stopWrites && path.endsWith('/file') && body.includes('.cancel')
        ? new Response('sandbox unreachable', { status: 503 })
        : undefined;
    });

    try {
      const session = await rig.create();
      const call = rig.bash('printf started; sleep 30; printf must-not-survive');
      const active = await rig.accepted(await rig.send(session.id, 'Run and cancel', undefined, call));
      const dispatched = await waitFor(async () => identity);
      // The command runs in the sandbox before its writes fail.
      await waitFor(
        () => commandProgress(dispatched),
        (progress) => progress?.output.includes('started') === true,
      );
      stopWrites = true;

      const cancelled = await rig.api(rig.conversation(session.id) + '/cancel', {
        operationId: crypto.randomUUID(),
        runId: active.runId,
      });

      assert.equal(cancelled.status, 503);

      const tool = (snapshot: Snapshot) =>
        snapshot.history.entries.find((entry) => entry.kind === 'tool' && entry.toolCallId === call.id);

      const outcome = (snapshot: Snapshot) => {
        const entry = tool(snapshot);

        return entry?.kind === 'tool' ? entry.outcome.kind : undefined;
      };

      // The stop marker stays unwritable until the client has seen the uncertain entry: the reconciler runs every
      // 500 ms, and with the writes already working it could resolve the entry before the stream's first snapshot.
      const stream = await connect(rig, session.id, {});
      const uncertain = await stream.until((snapshot) => outcome(snapshot) === 'uncertain');
      const id = tool(uncertain)?.id;
      stopWrites = false;
      await stream.until((snapshot) => outcome(snapshot) !== undefined && outcome(snapshot) !== 'uncertain');
      await stream.close();

      const resent = stream.received.filter(
        ({ event }) => event.kind === 'entries' && event.entries.some((entry) => entry.id === id),
      );

      assert.ok(resent.length >= 1, 'the changed entry came again as an entries event');
      assert.ok(
        stream.received.every(({ event }, index) => index === 0 || event.kind !== 'snapshot'),
        'no reset',
      );
    } finally {
      await rig.close();
    }
  },
);

test(
  'a streaming burst never asks the provider; the heartbeat is a session event that reads the sandbox state',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ SSE_HEARTBEAT_MS: '3000', SANDBOX_STATE_CACHE_MS: '1' });
    const marks = Array.from({ length: 24 }, (_, index) => `<${index}>`);
    rig.setAnswer(() => streamedAnswer(model.id, marks, 50));

    try {
      const session = await rig.create();
      const stream = await connect(rig, session.id, {});
      await stream.read();
      await rig.accepted(await rig.send(session.id, 'Stream an answer'));

      const showing = (mark: string) => (snapshot: Snapshot) =>
        JSON.stringify(snapshot.live.message ?? '').includes(mark);

      await stream.until(showing('<2>'));
      const before = stateReads(rig, session.workspace.id);
      await stream.until(showing('<16>'));
      assert.equal(stateReads(rig, session.workspace.id), before);

      await stream.until((state) => state.session.run.kind === 'completed');
      const { history } = await converge(stream, () => rig.snapshot(session.id));

      // The app keeps a streamed answer on one row by this: the saved entry carries the live message's start time.
      const starts = new Set(stream.received.flatMap(({ state }) => state.live.message?.createdAt ?? []));
      const saved = history.entries.filter((entry) => entry.kind === 'message' && entry.role === 'assistant');
      assert.deepEqual(
        [...starts],
        saved.map(({ createdAt }) => createdAt),
      );

      const quiet = stateReads(rig, session.workspace.id);

      // Within one 4 s heartbeat a frame reads the sandbox state, then sends the session; 12 s leaves room for load.
      const deadline = Date.now() + 12_000;

      for (;;) {
        const { event, id } = await stream.readBefore(deadline, 'a heartbeat');

        if (event.kind !== 'session') continue;
        assert.equal(id, undefined);

        if (stateReads(rig, session.workspace.id) > quiet) break;
      }

      await stream.close();
    } finally {
      await rig.close();
    }
  },
);
