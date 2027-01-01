import assert from 'node:assert/strict';
import test from 'node:test';

import type { Entry, Snapshot } from '@cloud-swe/protocol';

import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import type { ConversationStream } from '../support/live-client.ts';
import { modelAnswer, streamedAnswer } from '../support/model-answer.ts';
import { model, userMessage, waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress } from '../support/sandbox-reader.ts';

/** The kinds of the first events, which arrive in one frame. */
async function firstKinds(stream: ConversationStream, count: number) {
  const kinds: string[] = [];

  for (let index = 0; index < count; index++) kinds.push((await stream.read()).event.kind);
  stream.close();

  return kinds;
}

/** How often the sandbox's provider was asked for its state. */
const stateReads = (rig: Rig, workspaceId: string) =>
  rig.requests('GET', new RegExp(`^/workspaces/${workspaceId}$`)).length;

test('a snapshot, deltas, resume by entry ID, and rewind follow rebuild the server snapshot', async () => {
  await using rig = await lifecycleRig();

  const session = await rig.create();
  const stream = await rig.events(session.id);
  const first = await stream.read();
  assert.equal(first.event.kind, 'snapshot');

  // Longer than the 100 ms in which changes share a frame, so the running call has one of its own.
  await rig.run(session.id, 'Run a command', rig.bash('printf delta-output; sleep 0.5'));
  const expected = await stream.converge(() => rig.snapshot(session.id));
  stream.close();

  const later = stream.received.slice(1).map(({ event }) => event.kind);
  assert.deepEqual([...new Set(later)].sort(), ['entries', 'live', 'session'], 'no second snapshot');

  const ids: string[] = expected.history.entries.map((entry) => entry.id);
  const [mid, newest] = [ids[1], ids.at(-1)];
  assert.ok(mid && newest && ids.length >= 4, `entries ${ids.join(',')}`);

  const upTo = (id: string): Snapshot => ({
    ...expected,
    history: { ...expected.history, entries: expected.history.entries.slice(0, ids.indexOf(id) + 1) },
  });

  // Mid-transcript: the entries after it, live and the session; the client then holds exactly the server's snapshot.
  const resumedAt = await rig.events(session.id, undefined, upTo(mid));
  const kinds = await firstKinds(resumedAt, 3);
  assert.deepEqual(kinds, ['entries', 'live', 'session']);
  assert.deepEqual(resumedAt.held(), expected);
  assert.deepEqual(await firstKinds(await rig.events(session.id, undefined, upTo(newest)), 2), ['live', 'session']);

  // Rewind: old stream announces the new activeConversationId without resetting, and fork resumes cleanly.
  const second = await rig.create();
  await rig.run(second.id, 'Keep this');
  await rig.run(second.id, 'Cut this', rig.bash('printf cut-output'));

  const watching = await rig.events(second.id);
  const old = await watching.converge(() => rig.snapshot(second.id));

  const cutEntry = userMessage(old.history.entries, 'Cut this');
  const kept = old.history.entries.slice(0, old.history.entries.indexOf(cutEntry));
  const newestKept = kept.at(-1);
  assert.ok(newestKept);

  const fork = (await rig.rewind(second.id, cutEntry.id)).conversationId;
  const moved = await watching.until((state) => state.session.activeConversationId !== old.conversationId);
  watching.close();
  assert.equal(moved.session.activeConversationId, fork);
  assert.equal(watching.received.at(-1)?.event.kind, 'session');
  assert.equal(watching.received.filter(({ event }) => event.kind === 'snapshot').length, 1);
  assert.deepEqual(moved.history, old.history);

  // A cursor cut out by the rewind resets to a snapshot on the fork.
  const cut = { ...moved, history: { ...moved.history, entries: [cutEntry] } };
  assert.deepEqual(await firstKinds(await rig.events(second.id, fork, cut), 1), ['snapshot']);

  // Or the client drops what it holds from the cut on and resumes after the entry above it, with no snapshot.
  const held = { ...moved, conversationId: fork, history: { ...moved.history, entries: kept } };
  const resumed = await rig.events(second.id, fork, held);
  const forkExpected = await resumed.converge(() => rig.snapshot(second.id, fork));
  assert.ok(forkExpected.history.entries.length > kept.length, 'the fork has the notice entry');

  await rig.run(second.id, 'After the cut', undefined, fork);
  await resumed.converge(() => rig.snapshot(second.id, fork));
  resumed.close();
  assert.equal(resumed.received.filter(({ event }) => event.kind === 'snapshot').length, 0);
});

test('compaction adds its marker to the stream and takes nothing away', async () => {
  await using rig = await lifecycleRig();

  // The answer to the last long message says that the context is nearly full, so the next one has a summary before it.
  rig.setAnswer((body) => {
    if (body.includes('structured context checkpoint summary')) return modelAnswer(model.id, [], { text: 'SUMMARY' });

    return modelAnswer(model.id, [], {
      inputTokens: body.includes('three') && !body.includes('SUMMARY') ? 390_000 : 3,
    });
  });

  const session = await rig.create();

  for (const label of ['one', 'two', 'three']) {
    await rig.run(session.id, `${label} ` + 'lorem '.repeat(10_000));
  }

  const stream = await rig.events(session.id);
  assert.equal((await stream.read()).event.kind, 'snapshot');
  await rig.run(session.id, 'four');

  const deadline = Date.now() + 10_000;
  const isMarker = (entry: Entry) => entry.kind === 'compaction';
  let marked;

  while (!marked) {
    const { event } = await stream.readBefore(deadline, "the compaction's marker");
    marked = event.kind === 'entries' && event.entries.some(isMarker);
  }

  await stream.converge(() => rig.snapshot(session.id));
  assert.equal(stream.received.filter(({ event }) => event.kind === 'snapshot').length, 1, 'no reset');
  const { entries } = (await rig.snapshot(session.id)).history;
  assert.equal(entries.filter((entry) => entry.kind === 'message').length, 8);
  assert.equal(entries.findIndex(isMarker), entries.length - 2);
  stream.close();
});

test('a committed tool entry whose remote outcome resolves is sent again with its ID', async () => {
  await using rig = await lifecycleRig({ COMMAND_RECONCILE_MS: '500' });
  let stopWrites = false;
  let identity: ReturnType<typeof commandIdentity> | undefined;

  // The stop marker can't be written, so the cancelled command stays open and its committed result is uncertain.
  rig.setIntercept(({ path, body }) => {
    if (path.endsWith('/commands')) identity = commandIdentity(body);

    return stopWrites && path.endsWith('/file') && body.includes('.cancel')
      ? new Response('sandbox unreachable', { status: 503 })
      : undefined;
  });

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

  assert.equal((await rig.cancel(session.id, active.runId)).status, 503);

  const tool = (snapshot: Snapshot) =>
    snapshot.history.entries.find((entry) => entry.kind === 'tool' && entry.toolCallId === call.id);

  const outcome = (snapshot: Snapshot) => {
    const entry = tool(snapshot);

    return entry?.kind === 'tool' ? entry.outcome.kind : undefined;
  };

  // The stop marker stays unwritable until the client has seen the uncertain entry: the reconciler runs every
  // 500 ms, and with the writes already working it could resolve the entry before the stream's first snapshot.
  const stream = await rig.events(session.id);
  const uncertain = await stream.until((snapshot) => outcome(snapshot) === 'uncertain');
  const id = tool(uncertain)?.id;
  stopWrites = false;
  await stream.until((snapshot) => outcome(snapshot) !== undefined && outcome(snapshot) !== 'uncertain');
  stream.close();

  const resent = stream.received.filter(
    ({ event }) => event.kind === 'entries' && event.entries.some((entry) => entry.id === id),
  );

  assert.ok(resent.length >= 1, 'the changed entry came again as an entries event');
  assert.ok(
    stream.received.every(({ event }, index) => index === 0 || event.kind !== 'snapshot'),
    'no reset',
  );
});

test('a streaming burst never asks the provider, and a quiet chat asks once in each check', async () => {
  await using rig = await lifecycleRig({ LIVE_CHECK_MS: '3000', SANDBOX_STATE_CACHE_MS: '1' });
  const marks = Array.from({ length: 24 }, (_, index) => `<${index}>`);
  rig.setAnswer(() => streamedAnswer(model.id, marks, 50));

  const session = await rig.create();
  const stream = await rig.events(session.id);
  await stream.read();
  await rig.accepted(await rig.send(session.id, 'Stream an answer'));

  const showing = (mark: string) => (snapshot: Snapshot) => JSON.stringify(snapshot.live.message ?? '').includes(mark);

  await stream.until(showing('<2>'));
  const before = stateReads(rig, session.workspace.id);
  await stream.until(showing('<16>'));
  assert.equal(stateReads(rig, session.workspace.id), before);

  await stream.until((state) => state.session.run.kind === 'completed');
  const { history } = await stream.converge(() => rig.snapshot(session.id));

  // The app keeps a streamed answer on one row by this: the saved entry carries the live message's start time.
  const starts = new Set(stream.received.flatMap(({ state }) => state.live.message?.createdAt ?? []));
  const saved = history.entries.filter((entry) => entry.kind === 'message' && entry.role === 'assistant');
  assert.deepEqual(
    [...starts],
    saved.map(({ createdAt }) => createdAt),
  );

  const quiet = stateReads(rig, session.workspace.id);

  // Nothing happens in the chat, and its sandbox is still looked at.
  await waitFor(
    async () => stateReads(rig, session.workspace.id),
    (reads) => reads > quiet,
  );
  stream.close();
});
