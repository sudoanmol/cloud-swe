/**
 * Path: server/test/anthropic-live.test.ts
 * Used by: pnpm test.
 * Purpose: Sends the real model through the Worker with the Docker sandbox: a turn that must run a tool, its event stream and usage, a rewind the model must continue from, work it must split across subagents, a server it must start with bash_background, and a wrong key's sanitized failure; runs only with pnpm test --anthropic, and is billed.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Session, Snapshot } from '@cloud-swe/protocol';
import { Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import { failureMessage } from '../src/sessions/failures.ts';
import { sameState, sessionEvents } from './event-stream.ts';
import { type Answer, lifecycleRig } from './lifecycle-rig.ts';
import { headers, runEnded, sandboxRun, storedText, waitFor } from './rig.ts';
import { forwardOutbound } from './runtime.ts';
import { reports, subagentOf, userMessages } from './subagent-model.ts';

// Billed at cents a run: runs only with MODEL_BACKEND=anthropic, which pnpm test --anthropic sets.
const live = process.env.MODEL_BACKEND === 'anthropic';
const key = process.env.ANTHROPIC_API_KEY ?? '';

/** Sends a model request, whose body the rig has already read, on to the real Anthropic API. */
const toAnthropic: Answer = (body, request) =>
  forwardOutbound(new WorkerRequest(request.url, { method: request.method, headers: request.headers, body }));

const assistantText = (entries: Snapshot['history']['entries']) =>
  entries
    .flatMap((entry) => (entry.kind === 'message' && entry.role === 'assistant' ? entry.content : []))
    .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
    .join('\n');

const promptTokens = ({ usage }: Pick<Session, 'usage'>) => usage.input + usage.cacheRead + usage.cacheWrite;

test(
  'the real model runs a shell command, streams its answer and is billed',
  { skip: !live, timeout: 300_000 },
  async (t) => {
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: key });
    rig.setAnswer(toAnthropic);

    try {
      const session = await rig.create();
      await waitFor(
        () => rig.boxState(session.workspace.id),
        (state) => state === 'running',
      );
      // Only a command in the sandbox can find this out.
      const token = crypto.randomUUID();
      assert.equal((await sandboxRun(session.workspace.id, `printf %s ${token} > live-check.txt`)).code, 0);
      const before = await rig.session(session.id);

      const stream = await sessionEvents(
        new URL(rig.conversation(session.id) + '/events', rig.base()),
        headers,
        undefined,
        240_000,
      );

      assert.equal((await stream.read()).event.kind, 'snapshot');

      // Three sentences, so the answer streams for longer than Pi waits before writing its first partial.
      await rig.accepted(
        await rig.send(
          session.id,
          'Use your bash tool to run `cat live-check.txt` in your working directory. Then reply with the exact output and three sentences saying what you ran and what it showed.',
        ),
      );

      await stream.until((state) => runEnded(state.thread));
      const done = await rig.thread(session.id);

      // The events after the run ended can trail the server's state by a frame.
      let snapshot = await rig.snapshot(session.id);

      while (!sameState(stream.held().snapshot, snapshot)) {
        await stream.next();
        snapshot = await rig.snapshot(session.id);
      }

      await stream.close();

      await t.test('the run calls a tool in the sandbox and finishes with what it read', () => {
        assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));

        const read = snapshot.history.entries.find(
          (entry) =>
            entry.kind === 'tool' && entry.outcome.kind === 'succeeded' && entry.outcome.output?.includes(token),
        );

        assert.ok(read, 'a tool succeeded with the file contents');
        assert.match(
          assistantText(snapshot.history.entries.slice(snapshot.history.entries.indexOf(read))),
          new RegExp(token),
        );
      });

      await t.test('the stream showed the partial message, rebuilds the snapshot, and usage grew', async () => {
        const events = stream.received.map(({ event }) => event);
        const partial = events.findIndex((event) => event.kind === 'live' && event.live.message !== null);

        const committed = events.findLastIndex(
          (event) =>
            event.kind === 'entries' &&
            event.entries.some((entry) => entry.kind === 'message' && entry.role === 'assistant'),
        );

        assert.ok(partial >= 0, 'a live event carried a partial assistant message');
        assert.ok(partial < committed, 'before an assistant entry committed');
        assert.ok(sameState(stream.held().snapshot, snapshot), 'the events rebuild the server snapshot');

        // Pi marks the newest message for the prompt cache, so most prompt tokens may count as cache writes or reads.
        assert.ok(promptTokens(done) > promptTokens(before), 'prompt tokens grew');
        assert.ok(done.usage.output > before.usage.output, 'output tokens grew');
        assert.ok(done.usage.cost.total > before.usage.cost.total, 'the cost grew');

        const stored = await storedText(rig.storage);
        assert.equal(stored.includes(key), false, 'no Thread stores the key');
      });
    } finally {
      await rig.close();
    }
  },
);

test(
  'after a rewind the real model continues from above the cut, also when the cut is inside a tool round',
  { skip: !live, timeout: 300_000 },
  async () => {
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: key });
    rig.setAnswer(toAnthropic);

    /** Sends a message to the conversation and returns what the assistant said in that run. */
    const ask = async (sessionId: string, conversationId: string, text: string) => {
      const before = (await rig.history(sessionId, conversationId)).entries.length;
      await rig.accepted(await rig.send(sessionId, text, undefined, undefined, conversationId));
      const done = await waitFor(() => rig.thread(sessionId), runEnded, 240_000);
      assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));
      const entries = (await rig.history(sessionId, conversationId)).entries;

      return { entries, said: assistantText(entries.slice(before)) };
    };

    try {
      const session = await rig.create();
      await waitFor(
        () => rig.boxState(session.workspace.id),
        (state) => state === 'running',
      );

      await ask(session.id, '1', 'Remember this code word: MANGO. Reply with just OK.');

      const changed = await ask(
        session.id,
        '1',
        'Change of plan: the code word is now PAPAYA, and MANGO is wrong. Use your bash tool to run `printf changed`, then reply with just OK.',
      );

      // Going back to before the change: the model must not know the second word, and the cut part ran bash.
      const change = changed.entries.findLast((entry) => entry.kind === 'message' && entry.role === 'user');
      assert.ok(change);
      const fork = (await rig.rewind(session.id, change.id)).conversationId;
      const first = await ask(session.id, fork, 'What is the code word? Reply with only the code word.');
      assert.match(first.said, /MANGO/);
      assert.doesNotMatch(first.said, /PAPAYA/);

      // A cut between a tool call and its result: the provider accepts the result Pi fills in.
      const ran = await ask(session.id, fork, 'Use your bash tool to run `printf again`, then reply with just OK.');
      const result = ran.entries.findLast((entry) => entry.kind === 'tool');
      assert.ok(result, 'a tool result to cut before');
      const second = (await rig.rewind(session.id, result.id, undefined, fork)).conversationId;
      const again = await ask(session.id, second, 'Reply with only the code word.');
      assert.match(again.said, /MANGO/);
      assert.doesNotMatch(again.said, /PAPAYA/);
    } finally {
      await rig.close();
    }
  },
);

const ProviderError = z.object({ error: z.object({ type: z.string().min(1), message: z.string().min(1) }) });

test(
  'a wrong key fails the run as auth, with none of the provider text',
  { skip: !live, timeout: 180_000 },
  async () => {
    const rig = await lifecycleRig();
    const wrong = `sk-ant-api03-wrong-${crypto.randomUUID()}`;
    const answers: { status: number; text: string }[] = [];

    rig.setAnswer(async (body, request) => {
      assert.equal(request.headers.get('x-api-key'), wrong, "the account's saved key is the one sent");
      const response = await toAnthropic(body, request);
      const text = await response.text();
      answers.push({ status: response.status, text });

      return new WorkerResponse(text, { status: response.status, headers: response.headers });
    });

    try {
      const saved = await rig.api('/v1/credentials/models/anthropic', { key: wrong }, 'PUT');
      assert.equal(saved.status, 200);
      assert.equal(z.object({ source: z.string() }).parse(await saved.json()).source, 'client');

      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Say hi'));
      const failed = await waitFor(() => rig.thread(session.id), runEnded, 120_000);

      assert.deepEqual(failed.run.kind === 'failed' && [failed.run.code, failed.run.message], [
        'auth',
        failureMessage('auth'),
      ]);
      assert.deepEqual(
        answers.map(({ status }) => status),
        [401],
        'one request, not retried',
      );

      const provider = ProviderError.parse(JSON.parse(answers[0]?.text ?? ''));

      const responses = [
        JSON.stringify(failed),
        await (await rig.api(rig.conversation(session.id) + '/snapshot')).text(),
        await (await rig.api(rig.conversation(session.id) + '/history?limit=100')).text(),
        await storedText(rig.storage),
      ];

      for (const text of responses) {
        assert.equal(text.includes(provider.error.message), false, "the provider's message is nowhere");
        assert.equal(text.includes(provider.error.type), false, "the provider's error type is nowhere");
        assert.equal(text.includes(wrong), false, 'the key is nowhere');
      }
    } finally {
      await rig.close();
    }
  },
);

test(
  'the real model starts a long-running server with bash_background, not with & in bash',
  { skip: !live, timeout: 300_000 },
  async () => {
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: key });
    rig.setAnswer(toAnthropic);

    try {
      const session = await rig.create();
      await waitFor(
        () => rig.boxState(session.workspace.id),
        (state) => state === 'running',
      );
      const server = `require('node:http').createServer((_, res) => res.end('ok')).listen(4100, () => console.log('listening on 4100'));`;
      assert.equal((await sandboxRun(session.workspace.id, `printf %s "${server}" > server.js`)).code, 0);

      await rig.accepted(
        await rig.send(
          session.id,
          'Start the dev server with `node server.js` in your working directory. It must keep running after you finish. Then tell me the first line it printed.',
        ),
      );

      const done = await rig.settled(session.id);
      assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));
      const { entries } = (await rig.snapshot(session.id)).history;
      const tools = entries.flatMap((entry) => (entry.kind === 'tool' ? [entry] : []));
      const command = (entry: (typeof tools)[number]) => String(entry.arguments?.command ?? '');

      assert.ok(
        tools.some((entry) => entry.name === 'bash_background' && command(entry).includes('server.js')),
        JSON.stringify(tools.map((entry) => [entry.name, entry.arguments])),
      );
      assert.equal(
        tools.some((entry) => entry.name === 'bash' && /server\.js[^\n]*&\s*$|nohup|setsid/m.test(command(entry))),
        false,
        'no server started with & in bash',
      );
      assert.match(assistantText(entries), /listening on 4100/);

      const [started] = (await rig.session(session.id)).backgroundCommands;
      assert.equal(started?.state, 'running');
    } finally {
      await rig.close();
    }
  },
);

test(
  'the real model splits two jobs across subagents, answers a worker that asks, and hears each result',
  { skip: !live, timeout: 900_000 },
  async (t) => {
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: key });
    rig.setAnswer(toAnthropic);

    const toolsOf = async (sessionId: string, threadId: string) => {
      const thread = await rig.thread(sessionId, threadId);
      const { entries } = await rig.history(sessionId, thread.activeConversationId);

      return entries.flatMap((entry) => (entry.kind === 'tool' ? [entry] : []));
    };

    const shown = (tools: Awaited<ReturnType<typeof toolsOf>>, text: string) =>
      tools.some((entry) => 'output' in entry.outcome && entry.outcome.output?.includes(text));

    const said = async (sessionId: string) => assistantText((await rig.history(sessionId, '1')).entries);

    try {
      const session = await rig.create();
      await waitFor(
        () => rig.boxState(session.workspace.id),
        (state) => state === 'running',
      );
      // Only a command in the sandbox can read these.
      const [alpha, beta] = [crypto.randomUUID(), crypto.randomUUID()];

      const wrote = await sandboxRun(
        session.workspace.id,
        `printf %s ${alpha} > alpha.txt; printf %s ${beta} > beta.txt`,
      );

      assert.equal(wrote.code, 0);

      await rig.accepted(
        await rig.send(
          session.id,
          'Two independent jobs, to run in parallel with your subagent tool, one worker each. Worker `alpha` reads `alpha.txt` at the sandbox root and reports its exact contents. Worker `beta` reads `beta.txt` at the sandbox root and reports its exact contents. Do not read the files yourself. When both have reported, reply with both contents.',
        ),
      );

      await waitFor(
        () => said(session.id),
        (text) => text.includes(alpha) && text.includes(beta),
        420_000,
      );
      await rig.settled(session.id);

      await t.test('each job ran in its own worker and came back as a report', async () => {
        const primary = await toolsOf(session.id, session.id);
        assert.equal(shown(primary, alpha) || shown(primary, beta), false, 'the orchestrator read neither file');

        for (const [name, token] of [
          ['alpha', alpha],
          ['beta', beta],
        ] as const) {
          const worker = await subagentOf(rig, session.id, name);
          assert.equal((await rig.thread(session.id, worker.id)).run.kind, 'completed');
          assert.ok(shown(await toolsOf(session.id, worker.id), token), `${name} read its file`);
        }

        const heard = await reports(rig, session.id);
        assert.deepEqual([...new Set(heard.map(({ from }) => from?.name))].toSorted(), ['alpha', 'beta']);
        t.diagnostic(`subagent calls: ${JSON.stringify(primary.map((entry) => entry.arguments?.action))}`);
      });

      await t.test('a worker that needs a decision asks the orchestrator and finishes with the reply', async () => {
        const word = `KIWI-${crypto.randomUUID().slice(0, 8)}`;

        await rig.accepted(
          await rig.send(
            session.id,
            `Spawn one more worker named \`asker\`. Its job is to write a code word into \`word.txt\` at the sandbox root. Only you know the code word, and the worker must ask you for it: do not put it in the task. The code word is ${word}. Tell me when the file is written.`,
          ),
        );

        await waitFor(
          () => sandboxRun(session.workspace.id, 'cat word.txt 2>/dev/null'),
          ({ output }) => output.includes(word),
          420_000,
        );

        const asker = await subagentOf(rig, session.id, 'asker');
        await waitFor(() => rig.thread(session.id, asker.id), runEnded, 240_000);
        const tools = await toolsOf(session.id, asker.id);
        assert.ok(
          tools.some((entry) => entry.name === 'message_agent'),
          JSON.stringify(tools.map((entry) => entry.name)),
        );

        const replies = (await userMessages(rig, session.id, asker.id)).filter(({ from }) => from?.kind === 'report');
        assert.ok(
          replies.some(({ text }) => text.includes(word)),
          'the reply reached the worker',
        );

        // Its answer after the reply reaches the orchestrator, which was told to say when the file is written.
        const before = (await reports(rig, session.id)).filter(({ from }) => from?.name === 'asker').length;
        assert.ok(before >= 1, 'the orchestrator heard from the worker');
        const done = await rig.settled(session.id);
        assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));
      });
    } finally {
      await rig.close();
    }
  },
);
