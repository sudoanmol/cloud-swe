/**
 * Path: server/test/session-title.test.ts
 * Used by: pnpm test.
 * Purpose: A session's title from the title model: the provisional first-line title, the model's title reaching the snapshot, the event stream and the list, a rename winning over a late answer, a failed or hung request keeping the provisional title and the next message trying again, the base repository named in the request, no request once titled, nothing secret printed, and how an answer is cleaned and a request built without splitting an emoji.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ListSessionsResponse, SESSION_TITLE_LIMIT } from '@cloud-swe/protocol';
import { Type } from '@earendil-works/pi-ai';
import type { Response as WorkerResponse } from 'miniflare';

import { sessionModels } from '../src/sessions/models.ts';
import { cleanTitle, TITLE_INPUT_LIMIT, titleRequest } from '../src/sessions/title.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { generatedTitle, providerError, titleAnswer, titledMessage } from './model-answer.ts';
import { printed, waitFor } from './rig.ts';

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
  assert.equal(
    titleRequest('Fix the parser', 'acme/web'),
    'Repository: acme/web (leave it out of the title)\n\n<message>\nFix the parser\n</message>',
  );
  assert.match(titleRequest('Fix it', undefined), /^Repository: none\n/);

  const cut = titleRequest('a'.repeat(TITLE_INPUT_LIMIT + 50), undefined);
  assert.ok(cut.includes('a'.repeat(TITLE_INPUT_LIMIT) + '\n[The rest of the message is cut]'));
  assert.equal(cut.includes('a'.repeat(TITLE_INPUT_LIMIT + 1)), false);

  const emoji = titleRequest('a'.repeat(TITLE_INPUT_LIMIT - 1) + '😀 tail', undefined);
  assert.ok(emoji.isWellFormed(), 'the cut drops half of an emoji');
  assert.ok(emoji.includes('a'.repeat(TITLE_INPUT_LIMIT - 1) + '\n[The rest of the message is cut]'));
});

test('the model double knows a title request by what pi-ai sends, and no agent request is one', async () => {
  const bodies: string[] = [];

  const models = sessionModels(
    async () => 'test-key',
    () => Promise.reject(new Error('no images')),
  );

  const model = models.getModel('anthropic', 'claude-haiku-5-5');
  assert.ok(model);

  const capture: typeof fetch = async (_url, init) => {
    bodies.push(String(init?.body));

    return new Response('{}', { status: 500 });
  };

  const user = (content: string) => ({ role: 'user' as const, content, timestamp: Date.now() });
  const request = titleRequest('Fix it\nnow', 'acme/web');
  await models.completeSimple(model, { systemPrompt: 'Title it', messages: [user(request)] }, { fetch: capture });

  const tool = { name: 'bash', description: 'Runs a command', parameters: Type.Object({}) };
  await models.completeSimple(model, { messages: [user(request)], tools: [tool] }, { fetch: capture });

  assert.equal(titledMessage(bodies[0] ?? ''), 'Fix it\nnow');
  assert.equal(titledMessage(bodies[1] ?? ''), undefined, 'a request that offers tools is the agent');
});

test(
  'the title model names the session beside the run, a rename wins, and a failure is retried',
  { timeout: 180_000 },
  async (t) => {
    const key = `sk-ant-title-test-${crypto.randomUUID()}`;
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: key, MAX_SANDBOXES: '6' });

    const list = async () => ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions;
    const listed = async (id: string) => (await list()).find((row) => row.id === id)?.title;
    const rename = (id: string, title: string) => rig.api(`/v1/sessions/${id}`, { title }, 'PATCH');

    /** Holds every title request until the test releases it. */
    const holdTitles = () => {
      const held: Array<() => void> = [];

      rig.setTitleAnswer(
        (body) =>
          new Promise<WorkerResponse>((resolve) => {
            held.push(() => resolve(titleAnswer(titledMessage(body) ?? '')));
          }),
      );

      return held;
    };

    try {
      await t.test('the first line shows at once, then the model title reaches snapshot, stream and list', async () => {
        const held = holdTitles();
        const session = await rig.create();
        const stream = await rig.events(session.id);
        const text = 'Fix the flaky parser test\nIt fails on CI about one run in five.';

        await rig.accepted(await rig.send(session.id, text));
        await waitFor(() => held.length > 0 || undefined);
        assert.equal(
          (await rig.session(session.id)).title,
          'Fix the flaky parser test',
          'provisional until the answer',
        );
        assert.equal(titledMessage(rig.titleBodies.at(-1) ?? ''), text, 'the model reads the whole message');

        held[0]?.();
        const generated = generatedTitle(text);
        await stream.until((state) => state.session.title === generated);
        await stream.close();
        assert.equal((await rig.snapshot(session.id)).session.title, generated);
        await waitFor(
          () => listed(session.id),
          (title) => title === generated,
        );
        assert.equal((await rig.settled(session.id)).run.kind, 'completed');
        rig.setTitleAnswer(undefined);
      });

      await t.test('a rename made before the answer arrives sticks', async () => {
        const held = holdTitles();
        const session = await rig.create();
        await rig.accepted(await rig.send(session.id, 'Add CSV export'));
        await waitFor(() => held.length > 0 || undefined);

        assert.equal((await rename(session.id, 'Exports')).status, 200);
        held[0]?.();
        await rig.settled(session.id);
        // Nothing can show the dropped answer, so this waits for it to have been handled.
        await setTimeout(1_000);
        assert.equal((await rig.session(session.id)).title, 'Exports');
        assert.equal(await listed(session.id), 'Exports');
        rig.setTitleAnswer(undefined);

        // The rename ended the provisional title, so a later message asks for none.
        const asked = rig.titleBodies.length;
        await rig.accepted(await rig.send(session.id, 'Also add JSON'));
        await rig.settled(session.id);
        // A quiet period: a title request would have gone out beside the run.
        await setTimeout(500);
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
            await rig.accepted(await rig.send(session.id, first));
            assert.equal((await rig.settled(session.id)).run.kind, 'completed', 'the run is untouched');
            await waitFor(() => (rig.titleBodies.length > asked ? true : undefined));
          });

          // The failure's own log line is the positive control: output from the Thread was captured.
          assert.match(output, /Session title not written/);
          assert.equal(output.includes(upstream), false, 'no provider text is printed');
          assert.equal(output.includes(key), false, 'the key is not printed');
          assert.equal((await rig.session(session.id)).title, 'Speed up the iOS build');

          // The next message asks again, about the first message, and its answer lands.
          rig.setTitleAnswer(undefined);
          await rig.accepted(await rig.send(session.id, 'Also cache the derived data'));
          await waitFor(
            () => rig.session(session.id),
            ({ title }) => title === generatedTitle(first),
          );
          assert.equal(titledMessage(rig.titleBodies.at(-1) ?? ''), first);
          await rig.settled(session.id);
        },
      );

      await t.test('the request names the base repository for the model to leave out', async () => {
        const session = await rig.create();

        const registered = await rig.api(`/test/sessions/${session.id}/repo`, {
          url: 'https://github.com/acme/web',
          path: 'web',
        });

        assert.equal(registered.status, 204);

        const asked = rig.titleBodies.length;
        await rig.accepted(await rig.send(session.id, 'Fix the checkout page'));
        const body = await waitFor(async () => rig.titleBodies[asked]);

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

        await rig.accepted(await rig.send(session.id, 'Now fix the type errors'));
        await rig.settled(session.id);
        // A quiet period: a title request would have gone out beside the run.
        await setTimeout(500);
        assert.equal(rig.titleBodies.length, asked);
        assert.equal((await rig.session(session.id)).title, generatedTitle('Upgrade to Zod 4'));
      });
    } finally {
      await rig.close();
    }
  },
);

test(
  'a title request that hangs is given up at its timeout, keeps the first line, and the next message retries',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig({ TITLE_TIMEOUT_MS: '500' });
    const held: Array<() => void> = [];

    // Never answers on its own: only the timeout ends the request.
    rig.setTitleAnswer(
      (body) =>
        new Promise<WorkerResponse>((resolve) => {
          held.push(() => resolve(titleAnswer(titledMessage(body) ?? '')));
        }),
    );

    try {
      const session = await rig.create();
      const first = 'Profile the slow search page\nIt takes four seconds to load.';

      const output = await printed(async () => {
        await rig.accepted(await rig.send(session.id, first));
        await waitFor(() => held.length > 0 || undefined);
        assert.equal((await rig.settled(session.id)).run.kind, 'completed', 'the run never waits on the title');
        // Well past the timeout, so the request has ended and logged why.
        await setTimeout(1_500);
      });

      assert.match(output, /Session title not written/);
      assert.equal((await rig.session(session.id)).title, 'Profile the slow search page');

      // An answer that arrives after the timeout is dropped with its request.
      held[0]?.();
      // A quiet period: nothing should change, and there is no state to wait for.
      await setTimeout(500);
      assert.equal((await rig.session(session.id)).title, 'Profile the slow search page');

      rig.setTitleAnswer(undefined);
      await rig.accepted(await rig.send(session.id, 'Start with the database queries'));
      await waitFor(
        () => rig.session(session.id),
        ({ title }) => title === generatedTitle(first),
      );
      await rig.settled(session.id);
    } finally {
      for (const release of held) release();
      await rig.close();
    }
  },
);
