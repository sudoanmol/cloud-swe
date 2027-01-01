import assert from 'node:assert/strict';
import test from 'node:test';

import type { Session } from '@cloud-swe/protocol';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer, providerError } from '../support/model-answer.ts';
import { model, refusal, storedText, userMessage, waitFor } from '../support/rig.ts';

const rawDetail = 'raw-provider-detail-never-persist';
const apiKey = 'compaction-key-never-persist';
const SUMMARY = 'SUMMARY-OF-EARLIER-WORK';
/** A summary in the format that is asked for. */
const summarized = () => modelAnswer(model.id, [], { text: `## Goal\n${SUMMARY}\n\n## Next Steps\n(none)` });

// Enough text that there is an old prefix to summarize (it keeps the newest ~20k estimated tokens).
const bulk = (label: string) => `${label} ` + 'lorem '.repeat(10_000);

// The context is measured from the newest answer's usage; this is above our 400k usable window minus the 16k reserve.
const NEAR_FULL = 390_000;

type Kind = 'summary' | 'turn';

test(
  'the harness compacts at the threshold and on overflow, fails clearly without a cut, and recovers from a restart',
  { timeout: 240_000 },
  async () => {
    await using rig = await lifecycleRig({ ANTHROPIC_API_KEY: apiKey });
    const turns: string[] = [];
    let summaries = 0;
    let inputTokens = 3;

    const turn = () => modelAnswer(model.id, [], { inputTokens });
    const normal = (kind: Kind) => (kind === 'summary' ? summarized() : turn());
    let respond: (kind: Kind, body: string) => Response | Promise<Response> = normal;

    rig.setAnswer((body) => {
      const kind = body.includes('structured context checkpoint summary') ? 'summary' : 'turn';

      if (kind === 'summary') summaries++;
      else turns.push(body);

      return respond(kind, body);
    });

    const create = async () => (await rig.create()).id;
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
      // (a) Threshold: a compaction runs before the next request, refuses rewind while active, and carries the summary.
      const threshold = await create();
      await fill(threshold, true);
      reset();

      const summaryGate = new Promise<void>((resolve) => {
        releaseSummary = resolve;
      });

      respond = async (kind) => {
        if (kind === 'turn') return turn();
        await summaryGate;

        return summarized();
      };

      await send(threshold, 'after the threshold');
      const during = await until(threshold, (s) => s.compacting);
      assert.equal(during.run.kind, 'running');
      assert.equal((await rig.snapshot(threshold)).session.compacting, true);

      // Rewind is refused while a compaction runs.
      const bulkTwo = userMessage((await rig.history(threshold)).entries, 'BULK-TWO');
      const refusedCut = await rig.rewindResponse(threshold, bulkTwo.id);
      assert.deepEqual(await refusal(refusedCut), { status: 409, code: 'session_not_idle' });
      assert.equal((await rig.session(threshold)).activeConversationId, rig.firstConversation(threshold));

      releaseSummary();
      const done = await settled(threshold);
      assert.equal(done.run.kind, 'completed');
      assert.equal(done.compacting, false);
      assert.equal(summaries, 1);
      assert.equal(turns.length, 1, 'the turn is requested once, after the summary');
      assert.match(turns[0] ?? '', new RegExp(SUMMARY));

      // The summary is not a message the person wrote: an entry of its own, between the message that
      // set the compaction off and its answer. What it summarizes stays in the transcript above it.
      const compacted = await rig.snapshot(threshold);
      const { context: before } = during;
      const { context: after } = compacted.session;
      assert.deepEqual([before.compactions, after.compactions], [0, 1]);
      assert.ok(after.tokens < before.tokens, `${after.tokens} of ${before.tokens}`);
      assert.ok(before.limit && before.tokens > before.limit - 20_000);

      const shown = compacted.history.entries.map(({ kind }) => kind);

      assert.deepEqual(shown.slice(-3), ['message', 'compaction', 'message']);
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

      // (e) A failing summary fails the run with a safe code, without provider text.
      await fill(threshold, true);
      reset();
      respond = (kind) => (kind === 'summary' ? providerError(401, 'authentication_error', rawDetail) : turn());
      await send(threshold, 'again after the threshold');
      const failed = await settled(threshold);
      assert.equal(failed.run.kind === 'failed' && failed.run.code, 'auth');
      assert.equal(failed.compacting, false);
      assert.equal(turns.length, 0);

      // (b) Overflow with a cut compacts and retries once, then succeeds.
      const overflow = await create();
      await fill(overflow, false);
      reset();
      let overflowed = false;
      respond = (kind) => {
        if (kind === 'summary') return summarized();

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

      // (c) Overflow with nothing to cut fails as a context overflow and never summarizes.
      const empty = await create();
      reset();
      respond = (kind) =>
        kind === 'summary'
          ? summarized()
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

      // (d) A restart during a compaction recovers, and a queued follow-up still runs.
      const restart = await create();
      await fill(restart, true);
      reset();
      let release = (_response: Response) => {};
      const hung = new Promise<Response>((resolve) => (release = resolve));
      respond = (kind) => (kind === 'summary' ? hung : turn());

      await send(restart, bulk('MARK-A'));
      await until(restart, (s) => s.compacting);
      await send(restart, 'MARK-B', 'followUp');
      assert.equal((await rig.session(restart)).pending.length, 2);

      reset();
      respond = normal;
      await rig.restart();
      // The stopped server never reads this answer.
      release(new Response('stopped', { status: 503 }));

      const resumed = await settled(restart);
      assert.equal(resumed.run.kind, 'completed');
      assert.equal(resumed.compacting, false);
      assert.match(turns.join('\n'), /MARK-B/);
      assert.match(turns.at(-1) ?? '', new RegExp(SUMMARY));

      // The summary is not what the list shows of a chat.
      const row = await rig.row(restart);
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
