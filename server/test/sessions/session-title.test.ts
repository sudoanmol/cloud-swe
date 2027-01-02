import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ModelProvider, OperationId, RunId, SESSION_TITLE_LIMIT } from '@cloud-swe/protocol';
import { z } from 'zod';

import { readEnv } from '../../src/env.ts';
import { Inputs } from '../../src/harness/inputs.ts';
import { sessionModels } from '../../src/sessions/pi-models.ts';
import { cleanTitle, TITLE_INPUT_LIMIT, titleRequest, writeTitle } from '../../src/sessions/title.ts';
import { baseRepo, fakeSession, noImages, storedSession, transcriptOf } from '../support/fakes.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { generatedTitle, providerError, titleAnswer, titledMessage } from '../support/model-answer.ts';
import { paying } from '../support/prompt-cache.ts';
import { providers } from '../support/providers.ts';
import { printed, waitFor } from '../support/rig.ts';
import { answerFetch, realFetch, settings } from '../support/server.ts';

test('an answer is cleaned to one line, without labels, quotes or end punctuation, within the limit', () => {
  assert.equal(cleanTitle('Fix GitHub sign-in redirect loop'), 'Fix GitHub sign-in redirect loop');
  assert.equal(cleanTitle('  "Speed up iOS CI build."  '), 'Speed up iOS CI build');
  assert.equal(cleanTitle('Title: **Upgrade to Zod 4**'), 'Upgrade to Zod 4');
  assert.equal(cleanTitle('\n\nReject expired coupons!\nBecause the message asks for it.'), 'Reject expired coupons');
  assert.equal(cleanTitle('“Command reconcile on paused sandboxes”…'), 'Command reconcile on paused sandboxes');
  assert.equal(cleanTitle('Fix   the\tparser'), 'Fix the parser');
  assert.equal(cleanTitle(''), undefined);
  assert.equal(cleanTitle(' \n "." \n'), undefined);

  const long = cleanTitle(Array.from({ length: 30 }, (_, n) => `word${n}`).join(' '));
  assert.ok(long !== undefined && long.length <= SESSION_TITLE_LIMIT, long);
  assert.match(long, /word\d+$/, 'a long answer is cut at a word');
  assert.equal(cleanTitle('x'.repeat(200))?.length, SESSION_TITLE_LIMIT);
});

test('a cut never splits an emoji, and a cut that leaves only punctuation is no title', () => {
  const straddling = cleanTitle('a'.repeat(SESSION_TITLE_LIMIT - 1) + '😀 and more');
  assert.equal(straddling, 'a'.repeat(SESSION_TITLE_LIMIT - 1));
  assert.ok(straddling?.isWellFormed());

  assert.equal(cleanTitle(`${'…'.repeat(SESSION_TITLE_LIMIT + 5)} x`), undefined);
  assert.equal(cleanTitle(`${'. '.repeat(SESSION_TITLE_LIMIT)}x`), undefined);
});

test('a request names the repository to leave out and carries the message, cut to its limit', () => {
  assert.ok(titleRequest('Fix the parser', 'acme/web').includes('acme/web'));
  assert.match(titleRequest('Fix it', undefined), /^Repository: none\n/);

  const cut = titleRequest('a'.repeat(TITLE_INPUT_LIMIT + 50), undefined);
  assert.ok(cut.includes('a'.repeat(TITLE_INPUT_LIMIT) + '\n[The rest of the message is cut]'));
  assert.equal(cut.includes('a'.repeat(TITLE_INPUT_LIMIT + 1)), false);

  const emoji = titleRequest('a'.repeat(TITLE_INPUT_LIMIT - 1) + '😀 tail', undefined);
  assert.ok(emoji.isWellFormed(), 'the cut drops half of an emoji');
  assert.ok(emoji.includes('a'.repeat(TITLE_INPUT_LIMIT - 1) + '\n[The rest of the message is cut]'));
});

test('every provider is asked for the title as JSON', async () => {
  try {
    for (const provider of ModelProvider.options) {
      const world = providers({ text: '{"title":"Fix the parser"}' });
      answerFetch(world.outbound);
      const operationId = OperationId.parse(crypto.randomUUID());
      const store = storedSession(fakeSession({ title: 'hey so', titleFrom: operationId }));
      const inputs = new Inputs(store.db, store.id, transcriptOf(store));

      inputs.add(store.requireSession().conversationId, {
        operationId,
        runId: RunId.parse(crypto.randomUUID()),
        mode: 'reject',
        from: { kind: 'person' },
        text: 'hey so the parser is broken',
        attachments: [],
      });

      await writeTitle({
        env: readEnv({ ...settings, DATA_DIR: 'unused' }),
        store,
        inputs,
        models: sessionModels(paying(), noImages),
        secrets: () => [],
        provider,
        changed: () => {},
      });

      assert.deepEqual(world.refused, []);
      assert.match(world.asked[0]?.body ?? '', /"additionalProperties":false/, provider);
      assert.equal(world.asked[0]?.session, provider.startsWith('opencode') ? store.id : null);
      assert.equal(store.requireSession().title, 'Fix the parser');
      store.db.close();
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

/** Holds every title request until the test releases it. */
function holdTitles(rig: Rig) {
  const held: Array<() => void> = [];

  rig.setTitleAnswer(
    (body) =>
      new Promise<Response>((resolve) => {
        held.push(() => resolve(titleAnswer(titledMessage(body) ?? '')));
      }),
  );

  return held;
}

test(
  'the title model names the session beside the run, a rename wins, and a failure is retried',
  { timeout: 180_000 },
  async (t) => {
    const key = `sk-ant-title-test-${crypto.randomUUID()}`;
    await using rig = await lifecycleRig({ ANTHROPIC_API_KEY: key });

    const listed = async (id: string) => (await rig.row(id))?.title;

    await t.test('the first line shows at once, then the model title reaches snapshot, stream and list', async () => {
      const held = holdTitles(rig);
      const session = await rig.create();
      const stream = await rig.events(session.id);
      const text = 'Fix the flaky parser test\nIt fails on CI about one run in five.';

      await rig.accepted(await rig.send(session.id, text));
      const answer = await waitFor(() => held[0]);
      assert.equal((await rig.session(session.id)).title, 'Fix the flaky parser test', 'provisional until the answer');
      assert.equal(titledMessage(rig.titleBodies.at(-1) ?? ''), text, 'the model reads the whole message');

      const { output_config: output } = z
        .object({
          output_config: z.object({
            effort: z.string(),
            format: z.object({ type: z.string(), schema: z.object({ required: z.array(z.string()) }) }),
          }),
        })
        .parse(JSON.parse(rig.titleBodies.at(-1) ?? ''));

      assert.equal(output.format.type, 'json_schema', 'the answer is JSON, so no reasoning can come before the title');
      assert.deepEqual(output.format.schema.required, ['title']);

      answer();
      const generated = generatedTitle(text);
      await stream.until((state) => state.session.title === generated);
      stream.close();
      assert.equal((await rig.snapshot(session.id)).session.title, generated);
      await waitFor(
        () => listed(session.id),
        (title) => title === generated,
      );
      assert.equal((await rig.settled(session.id)).run.kind, 'completed');
      rig.setTitleAnswer(undefined);
    });

    await t.test('a key in the first line is in neither title', async () => {
      const held = holdTitles(rig);
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, `Deploy with ${key}`));
      const answer = await waitFor(() => held[0]);
      assert.equal((await rig.session(session.id)).title, 'Deploy with [redacted]');
      answer();
      await waitFor(
        () => listed(session.id),
        (title) => title === 'About Deploy with [redacted]',
      );
      await rig.settled(session.id);
      rig.setTitleAnswer(undefined);
    });

    await t.test('a rename made before the answer arrives sticks', async () => {
      const held = holdTitles(rig);
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Add CSV export'));
      const answer = await waitFor(() => held[0]);

      await rig.update(session.id, { title: 'Exports' });
      answer();
      await rig.settled(session.id);
      // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming late title answer does not overwrite manual rename
      await setTimeout(300);
      assert.equal((await rig.session(session.id)).title, 'Exports');
      assert.equal(await listed(session.id), 'Exports');
      rig.setTitleAnswer(undefined);

      // The rename ended the provisional title, so a later message asks for none.
      const asked = rig.titleBodies.length;
      await rig.run(session.id, 'Also add JSON');
      // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming no background title request fires after manual rename
      await setTimeout(200);
      assert.equal(rig.titleBodies.length, asked);
    });

    await t.test(
      'a failed request keeps the first line, prints nothing secret, and the next message retries',
      async () => {
        const upstream = `upstream-detail-${crypto.randomUUID()}`;
        rig.setTitleAnswer(() => providerError(400, 'invalid_request_error', upstream));
        const session = await rig.create();
        const first = 'Speed up the iOS build\nIt takes 25 minutes on CI.';
        const asked = rig.titleBodies.length;

        const output = await printed(async () => {
          await rig.run(session.id, first);
          await waitFor(() => rig.titleBodies[asked]);
        }, /Title not written/);

        // The failure's own log line is the positive control: the server's output was captured.
        assert.match(output, /Title not written/);
        assert.equal(output.includes(upstream), false, 'no provider text is printed');
        assert.equal(output.includes(key), false, 'the key is not printed');
        assert.equal((await rig.session(session.id)).title, 'Speed up the iOS build');

        // The next message asks again, about the first message, and its answer lands; later messages ask for none.
        rig.setTitleAnswer(undefined);
        await rig.accepted(await rig.send(session.id, 'Also cache the derived data'));
        await waitFor(
          () => rig.session(session.id),
          ({ title }) => title === generatedTitle(first),
        );
        assert.equal(titledMessage(rig.titleBodies.at(-1) ?? ''), first);
        await rig.settled(session.id);
        const titledCount = rig.titleBodies.length;
        await rig.run(session.id, 'One more change');
        assert.equal(rig.titleBodies.length, titledCount);
      },
    );

    await t.test('the request names the base repository for the model to leave out', async () => {
      const session = await rig.create();

      rig.store(session.id).saveRepos(baseRepo('https://github.com/acme/web', 'web'));

      const asked = rig.titleBodies.length;
      await rig.accepted(await rig.send(session.id, 'Fix the checkout page'));
      const body = await waitFor(() => rig.titleBodies[asked]);

      assert.match(body, /Repository: acme\/web \(leave it out of the title\)/);
      await waitFor(
        () => rig.session(session.id),
        ({ title }) => title === generatedTitle('Fix the checkout page'),
      );
      await rig.settled(session.id);
    });

    await t.test('once titled, later messages ask for no title', async () => {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Upgrade to Zod 4'));
      await waitFor(
        () => rig.session(session.id),
        ({ title }) => title === generatedTitle('Upgrade to Zod 4'),
      );
      await rig.settled(session.id);
      const asked = rig.titleBodies.length;

      await rig.run(session.id, 'Now fix the type errors');
      // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming already-titled chat sends no further title requests
      await setTimeout(500);
      assert.equal(rig.titleBodies.length, asked);
      assert.equal((await rig.session(session.id)).title, generatedTitle('Upgrade to Zod 4'));
    });
  },
);

test('a title request that hangs is given up at its timeout, keeps the first line, and the next message retries', async () => {
  // Long enough for the request to reach the model double first, so the timeout always ends a request that hangs.
  await using rig = await lifecycleRig({ TITLE_TIMEOUT_MS: '2000' });
  // Never answers on its own: only the timeout ends the request.
  const held = holdTitles(rig);

  try {
    const session = await rig.create();
    const first = 'Profile the slow search page\nIt takes four seconds to load.';

    // The request ends at its timeout and logs why; the capture waits for that line and fails without it.
    await printed(async () => {
      await rig.accepted(await rig.send(session.id, first));
      await waitFor(() => held.length > 0 || undefined);
      assert.equal((await rig.settled(session.id)).run.kind, 'completed', 'the run never waits on the title');
    }, /Title not written/);

    assert.equal((await rig.session(session.id)).title, 'Profile the slow search page');

    // An answer that arrives after the timeout is dropped with its request.
    held[0]?.();
    // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming answer arriving after timeout is dropped
    await setTimeout(500);
    assert.equal((await rig.session(session.id)).title, 'Profile the slow search page');

    // The retry must land however slow the machine is, so it runs with the production timeout: one short limit
    // would also end a healthy answer that load slowed past it.
    await rig.restart(undefined, { TITLE_TIMEOUT_MS: undefined });
    rig.setTitleAnswer(undefined);
    await rig.accepted(await rig.send(session.id, 'Start with the database queries'));
    await waitFor(
      () => rig.session(session.id),
      ({ title }) => title === generatedTitle(first),
    );
    await rig.settled(session.id);
  } finally {
    for (const release of held) release();
  }
});
