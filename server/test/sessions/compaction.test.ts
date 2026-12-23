import assert from 'node:assert/strict';
import test from 'node:test';

import type { Session } from '@cloud-swe/protocol';

import { failureMessage } from '../../src/sessions/failures.ts';
import { atRest, lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer, providerError } from '../support/model-answer.ts';
import { model, refusal, storedText, userMessage, waitFor } from '../support/rig.ts';

const rawDetail = 'raw-provider-detail-never-persist';
const apiKey = 'compaction-key-never-persist';
const SUMMARY = 'SUMMARY-OF-EARLIER-WORK';

// Enough text that Pi finds an old prefix to summarize (it keeps the newest ~20k estimated tokens).
const bulk = (label: string) => `${label} ` + 'lorem '.repeat(10_000);

// Pi measures the context from the newest answer's usage; this is above our 400k usable window minus the 16k reserve.
const NEAR_FULL = 390_000;

type Kind = 'summary' | 'turn';

test(
  'Pi compacts at the threshold and on overflow, fails clearly without a cut, and recovers from a restart',
  { timeout: 240_000 },
  async () => {
    await using rig = await lifecycleRig({ ANTHROPIC_API_KEY: apiKey });
    const turns: string[] = [];
    let summaries = 0;
    let inputTokens = 3;

    const turn = () => modelAnswer(model.id, [], { inputTokens });
    const normal = (kind: Kind) => (kind === 'summary' ? modelAnswer(model.id, [], { text: SUMMARY }) : turn());
    let respond: (kind: Kind, body: string) => Response | Promise<Response> = normal;

    rig.setAnswer((body) => {
      const kind = body.includes('context summarization assistant') ? 'summary' : 'turn';

      if (kind === 'summary') summaries++;
      else turns.push(body);

      return respond(kind, body);
    });

    const create = async () => (await rig.create()).id;
    const compact = (id: string, body: { instructions?: string }) => rig.api(`${rig.conversation(id)}/compact`, body);
    const until = (id: string, done: (session: Session) => boolean) => waitFor(() => rig.session(id), done);

    const settled = (id: string) =>
      until(id, (s) => s.pending.length === 0 && ['completed', 'failed'].includes(s.run.kind));

    const send = async (id: string, text: string, mode = 'reject') =>
      rig.accepted(await rig.submit(id, { text, mode }));

    // Three large turns; the last answer reports a nearly full context when `full` is set.
    const fill = async (id: string, full: boolean) => {
      respond = normal;

      for (const label of ['BULK-ONE', 'BULK-TWO', 'BULK-THREE']) {
        inputTokens = full && label === 'BULK-THREE' ? NEAR_FULL : 3;
        await send(id, bulk(label));
        assert.equal((await settled(id)).run.kind, 'completed');
      }

      inputTokens = 3;
    };

    const reset = () => {
      turns.length = 0;
      summaries = 0;
    };

    let releaseSummary = () => {};

    try {
      // (a) Threshold: a blocking compaction runs before the next request, refuses rewind while active, and carries the summary.
      const threshold = await create();

      // While the chat is too short for a summary to cut much, compacting by hand is refused and reaches no model.
      await send(threshold, 'A short chat.');
      assert.equal((await settled(threshold)).run.kind, 'completed');
      const tooShort = await compact(threshold, {});
      assert.deepEqual(await refusal(tooShort), { status: 409, code: 'nothing_to_compact' });
      assert.equal((await rig.session(threshold)).compaction, null);
      assert.equal(summaries, 0, 'a refused compaction never reaches the model');

      await fill(threshold, true);
      reset();

      const summaryGate = new Promise<void>((resolve) => {
        releaseSummary = resolve;
      });

      respond = async (kind) => {
        if (kind === 'turn') return turn();
        await summaryGate;

        return modelAnswer(model.id, [], { text: SUMMARY });
      };

      await send(threshold, 'after the threshold');
      const during = await until(threshold, (s) => s.compaction !== null);
      assert.deepEqual(
        {
          reason: during.compaction?.reason,
          blocking: during.compaction?.blocking,
          attempt: during.compaction?.attempt,
        },
        { reason: 'threshold', blocking: true, attempt: 1 },
      );

      const snapshot = await rig.snapshot(threshold);
      assert.equal(snapshot.session.compaction?.reason, 'threshold');

      // Rewind is refused while a compaction runs.
      const bulkTwo = userMessage((await rig.history(threshold)).entries, 'BULK-TWO');
      const refusedCut = await rig.rewindResponse(threshold, bulkTwo.id);
      assert.deepEqual(await refusal(refusedCut), { status: 409, code: 'session_not_idle' });
      assert.equal((await rig.session(threshold)).activeConversationId, '1');

      releaseSummary();
      const done = await settled(threshold);
      assert.equal(done.run.kind, 'completed');
      assert.equal(done.compaction, null);
      assert.equal(done.compactionFailure, null);
      assert.equal(summaries, 1);
      assert.equal(turns.length, 1, 'the turn is requested once, after the summary');
      assert.match(turns[0] ?? '', new RegExp(SUMMARY));

      // The summary is Pi's context marker, not a message the person wrote: a native entry, between the message that
      // set the compaction off and its answer. What it summarizes stays in the transcript above it.
      const compacted = await rig.snapshot(threshold);

      // Pi also writes the run's system prompt after the marker, which no client shows.
      const shown = compacted.history.entries
        .map((entry) => (entry.kind === 'native' ? entry.nativeKind : entry.kind))
        .filter((kind) => kind !== 'pi.system');

      assert.deepEqual(shown.slice(-3), ['message', 'pi.compaction', 'message']);
      assert.ok(
        compacted.history.entries.some((entry) => entry.id === bulkTwo.id),
        'a summarized message stays in the snapshot',
      );
      assert.ok(
        !compacted.history.entries.some(
          (entry) => entry.kind === 'message' && JSON.stringify(entry.content).includes(SUMMARY),
        ),
        'no message carries the summary',
      );

      // (e) A failing summary fails the run with a safe code and records the failure, without provider text.
      await fill(threshold, true);
      reset();
      respond = (kind) => (kind === 'summary' ? providerError(401, 'authentication_error', rawDetail) : turn());
      await send(threshold, 'again after the threshold');
      const failed = await settled(threshold);
      assert.equal(failed.run.kind === 'failed' && failed.run.code, 'auth');
      assert.deepEqual(failed.compactionFailure, {
        reason: 'threshold',
        code: 'auth',
        message: failureMessage('auth'),
      });

      assert.equal(failed.compaction, null);
      assert.equal(turns.length, 0);

      // (b) Overflow with a cut compacts and retries once, then succeeds.
      const overflow = await create();
      await fill(overflow, false);
      reset();
      let overflowed = false;
      respond = (kind) => {
        if (kind === 'summary') return modelAnswer(model.id, [], { text: SUMMARY });

        if (overflowed) return turn();
        overflowed = true;

        return providerError(400, 'invalid_request_error', 'prompt is too long: 1100000 tokens > 1000000 maximum');
      };

      await send(overflow, 'overflow once');
      const recovered = await settled(overflow);
      assert.equal(recovered.run.kind, 'completed');
      assert.equal(summaries, 1);
      assert.equal(turns.length, 2);
      assert.match(turns[1] ?? '', new RegExp(SUMMARY));
      assert.equal(recovered.compactionFailure, null);

      // (c) Overflow with nothing to cut fails as a context overflow and never summarizes.
      const empty = await create();
      reset();
      respond = (kind) =>
        kind === 'summary'
          ? modelAnswer(model.id, [], { text: SUMMARY })
          : providerError(
              400,
              'invalid_request_error',
              `prompt is too long: 1100000 tokens > 1000000 maximum ${rawDetail}`,
            );

      await send(empty, 'too big from the start');
      const uncut = await settled(empty);
      assert.equal(uncut.run.kind === 'failed' && uncut.run.code, 'context_overflow');
      assert.equal(summaries, 0);
      assert.equal(turns.length, 1);

      // (d) A restart during a blocking compaction recovers, and a queued follow-up still runs.
      const restart = await create();
      await fill(restart, true);
      reset();
      let release = (_response: Response) => {};
      const hung = new Promise<Response>((resolve) => (release = resolve));
      respond = (kind) => (kind === 'summary' ? hung : turn());

      await send(restart, bulk('MARK-A'));
      await until(restart, (s) => s.compaction !== null);
      await send(restart, 'MARK-B', 'followUp');
      assert.equal((await rig.session(restart)).pending.length, 2);

      reset();
      respond = normal;
      await rig.restart();
      // The stopped server never reads this answer.
      release(new Response('stopped', { status: 503 }));

      const resumed = await settled(restart);
      assert.equal(resumed.run.kind, 'completed');
      assert.equal(resumed.compaction, null);
      assert.equal(resumed.compactionFailure, null);
      assert.match(turns.join('\n'), /MARK-B/);
      assert.match(turns.at(-1) ?? '', new RegExp(SUMMARY));

      // The client can compact by hand, with instructions.
      summaries = 0;
      const summaryBodies: string[] = [];
      respond = (kind, body) => {
        if (kind === 'summary') summaryBodies.push(body);

        return normal(kind);
      };

      assert.equal((await compact(threshold, { instructions: '' })).status, 400);
      assert.equal((await compact(threshold, { instructions: 'Keep MARK-MANUAL' })).status, 202);

      await waitFor(() => summaries, Boolean);
      assert.equal(summaries, 1, 'the manual compaction reached the model');
      assert.match(summaryBodies.at(-1) ?? '', /Keep MARK-MANUAL/);

      // The manual summary is now the conversation's newest record; the list row never previews the summary.
      await until(threshold, (s) => s.compaction === null);
      const row = await rig.row(threshold);
      assert.ok(row, 'the session is listed');
      assert.equal((row.preview ?? '').includes(SUMMARY), false, 'the list row never previews the summary');

      // Cutting before an entry older than the summary restores the earlier context without the summary.
      const { conversationId: rewound } = await rig.rewind(threshold, bulkTwo.id);
      reset();
      respond = normal;
      await rig.run(threshold, 'After the cut', undefined, rewound);
      const afterCut = turns.at(-1) ?? '';
      assert.ok(afterCut.includes('BULK-ONE'));
      assert.equal(afterCut.includes('BULK-TWO'), false);
      assert.equal(afterCut.includes(SUMMARY), false);

      // Nothing the provider said, or the key, is saved; the scan does find a message that is stored.
      const stored = await storedText(rig.dataDir);
      assert.ok(stored.includes('MARK-B'), 'the scan finds the stored message');
      assert.equal(stored.includes(rawDetail), false);
      assert.equal(stored.includes(apiKey), false);
    } finally {
      releaseSummary();
    }
  },
);

for (const ending of ['completed', 'failed'] as const)
  test(`a summary that arrives while a run goes on leaves the chat usable, and the run ends ${ending}`, async () => {
    await using rig = await lifecycleRig();
    const held = Promise.withResolvers<Response>();
    let summaries = 0;

    try {
      const { id } = await rig.create();
      // Not full enough to stop for a summary, so Pi asks for one beside the next run.
      for (const [words, inputTokens] of [
        [40_000, 1000],
        [20_000, 355_000],
      ] as const) {
        rig.setAnswer(() => modelAnswer(model.id, [], { text: 'word '.repeat(words), inputTokens }));
        await rig.run(id, bulk('BULK'));
      }

      rig.setAnswer((body) => {
        if (!body.includes('context summarization assistant')) return held.promise;
        summaries++;

        return modelAnswer(model.id, [], { text: SUMMARY });
      });
      await rig.accepted(await rig.send(id, 'Go on'));

      const during = await waitFor(
        () => rig.session(id),
        (session) => summaries > 0 && session.compaction === null,
      );
      assert.deepEqual([during.run.kind, during.pending.length], ['running', 1], 'the summary is no message');

      held.resolve(
        ending === 'completed' ? modelAnswer(model.id) : providerError(401, 'authentication_error', rawDetail),
      );
      assert.equal((await rig.settled(id)).run.kind, ending);
      rig.setAnswer(undefined);
      await rig.restart();
      await rig.run(id, 'And on');
      assert.match(rig.bodies.at(-1) ?? '', new RegExp(SUMMARY), 'the next run has the summary');
    } finally {
      held.resolve(modelAnswer(model.id));
    }
  });

test('one manual summary runs at a time, and one cut off by a restart goes on with no request', async () => {
  await using rig = await lifecycleRig({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const held = Promise.withResolvers<Response>();
  let summaries = 0;

  rig.setAnswer((body) => {
    if (!body.includes('context summarization assistant')) return modelAnswer(model.id);
    summaries++;

    return summaries === 1 ? held.promise : modelAnswer(model.id, [], { text: SUMMARY });
  });

  try {
    const { id } = await rig.create();

    for (const label of ['ONE', 'TWO', 'THREE']) {
      await rig.run(id, bulk(label));
    }

    // Nothing but the summary makes the restarted server open the chat.
    await atRest(rig, id);
    const compact = () => rig.api(`${rig.conversation(id)}/compact`, {});
    assert.equal((await compact()).status, 202);
    await waitFor(() => summaries === 1, Boolean);
    const again = await compact();
    assert.deepEqual(await refusal(again), { status: 409, code: 'compaction_running' });

    await rig.restart();
    await waitFor(() => summaries === 2, Boolean);
    await waitFor(
      () => rig.snapshot(id),
      ({ session, history }) =>
        session.compaction === null &&
        history.entries.some((entry) => entry.kind === 'native' && entry.nativeKind === 'pi.compaction'),
    );
  } finally {
    held.resolve(new Response('stopped', { status: 503 }));
  }
});
