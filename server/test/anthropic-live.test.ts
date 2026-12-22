/**
 * Path: server/test/anthropic-live.test.ts
 * Used by: bun run test.
 * Purpose: Sends the real model through the Worker with the Docker sandbox: a turn that must run a tool, its event stream and usage, a steer sent during a command that joins its run, a rewind the model must continue from, a server it must start with bash_background, a page it must check in the sandbox's browser, and a wrong key's sanitized failure; and asks the real title model for a session title. Runs only with bun run test --anthropic, and is billed.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { type Session, SESSION_TITLE_LIMIT, type Snapshot } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';
import { Request as WorkerRequest, Response as WorkerResponse } from 'miniflare';
import { z } from 'zod';

import type { Env } from '../src/env.ts';
import { registerRepo } from '../src/git/repos.ts';
import { failureMessage } from '../src/sessions/failures.ts';
import { sessionModels } from '../src/sessions/models.ts';
import { writeTitle } from '../src/sessions/title.ts';
import { readSession, writeSession } from '../src/thread-store.ts';
import { DockerExecResult } from '../src/workspaces/docker.ts';
import { sameState, sessionEvents } from './event-stream.ts';
import { fakeSession, memoryStorage } from './fakes.ts';
import { type Answer, lifecycleRig } from './lifecycle-rig.ts';
import { headers, runEnded, sandboxRun, storedText, waitFor } from './rig.ts';
import { forwardOutbound } from './runtime.ts';

// Billed at cents a run: runs only with MODEL_BACKEND=anthropic, which bun run test --anthropic sets.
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

const promptTokens = ({ usage }: Session) => usage.input + usage.cacheRead + usage.cacheWrite;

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

      await rig.accepted(
        await rig.send(
          session.id,
          'Use your bash tool to run `cat live-check.txt` in your working directory. Then reply with the exact output.',
        ),
      );

      await stream.until((state) => runEnded(state.session), 60_000);
      const toolRun = stream.received.length;

      // Anthropic sends an answer that follows a tool result whole, so only one without a tool can show a partial. A few
      // hundred words, so it streams for longer than Pi waits before writing its first one.
      await rig.accepted(
        await rig.send(session.id, 'Without using any tool, explain in about 300 words how the cat command works.'),
      );

      await stream.until((state) => state.session.run.kind === 'running', 60_000);
      await stream.until((state) => runEnded(state.session), 60_000);
      const done = await rig.session(session.id);

      // The events after the run ended can trail the server's state by a frame.
      const snapshot = await stream.converge(() => rig.snapshot(session.id), 60_000);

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
        const events = stream.received.slice(toolRun).map(({ event }) => event);

        const partial = events.findIndex(
          (event) => event.kind === 'live' && event.live.message?.content.some((block) => block.kind === 'text'),
        );

        const committed = events.findLastIndex(
          (event) =>
            event.kind === 'entries' &&
            event.entries.some((entry) => entry.kind === 'message' && entry.role === 'assistant'),
        );

        assert.ok(partial >= 0, 'a live event carried part of the answer');
        assert.ok(partial < committed, 'before an assistant entry committed');
        assert.ok(sameState(stream.held().snapshot, snapshot), 'the events rebuild the server snapshot');

        // Pi marks the newest message for the prompt cache, so most prompt tokens may count as cache writes or reads.
        assert.ok(promptTokens(done) > promptTokens(before), 'prompt tokens grew');
        assert.ok(done.usage.output > before.usage.output, 'output tokens grew');
        assert.ok(done.usage.cost.total > before.usage.cost.total, 'the cost grew');

        const stored = await storedText(rig.storage);
        assert.ok(stored.includes('live-check.txt'), 'the scan finds the stored message');
        assert.equal(stored.includes(key), false, 'no Thread stores the key');
      });
    } finally {
      await rig.close();
    }
  },
);

test(
  'a steer sent while the real model runs a command joins that run and is marked steered',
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
      const path = `/v1/sessions/${session.id}/conversations/1/messages`;
      const word = `steer-${crypto.randomUUID().slice(0, 8)}`;

      const first = await rig.accepted(
        await rig.send(session.id, 'Use your bash tool to run `sleep 15 && echo slept`, then reply in one sentence.'),
      );

      // The command is running, so the steer waits for the boundary after its tool round.
      await waitFor(
        () => rig.snapshot(session.id),
        (snapshot) => snapshot.live.tools.some((tool) => tool.name === 'bash' && tool.outcome.kind === 'running'),
        60_000,
      );

      const steer = await rig.accepted(
        await rig.api(path, {
          operationId: crypto.randomUUID(),
          text: `Also end your reply with the word ${word}.`,
          mode: 'steer',
        }),
      );

      const done = await waitFor(() => rig.session(session.id), runEnded, 120_000);
      // The session reports its newest message's run.
      assert.deepEqual(done.run, { kind: 'completed', runId: steer.runId });

      const entries = (await rig.history(session.id)).entries;
      const sent = entries.flatMap((entry) => (entry.kind === 'message' && entry.sent ? [entry.sent] : []));
      assert.deepEqual(sent, [
        { operationId: first.operationId, steered: false },
        { operationId: steer.operationId, steered: true },
      ]);
      assert.match(assistantText(entries), new RegExp(word), 'the model read the steer');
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
      const done = await waitFor(() => rig.session(sessionId), runEnded, 240_000);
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
    // Recorded here and asserted after the run: an assert inside the handler fails Miniflare's fetch, not the test.
    const sentKeys: Array<string | null> = [];

    rig.setAnswer(async (body, request) => {
      sentKeys.push(request.headers.get('x-api-key'));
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
      const failed = await waitFor(() => rig.session(session.id), runEnded, 120_000);

      assert.deepEqual(failed.run.kind === 'failed' && [failed.run.code, failed.run.message], [
        'auth',
        failureMessage('auth'),
      ]);
      assert.deepEqual(
        answers.map(({ status }) => status),
        [401],
        'one request, not retried',
      );

      assert.deepEqual(sentKeys, [wrong], "the account's saved key is the one sent");
      const provider = ProviderError.parse(JSON.parse(answers[0]?.text ?? ''));
      const stored = await storedText(rig.storage);
      assert.ok(stored.includes('Say hi'), 'the scan finds the stored message');

      const responses = [
        JSON.stringify(failed),
        await (await rig.api(rig.conversation(session.id) + '/snapshot')).text(),
        await (await rig.api(rig.conversation(session.id) + '/history?limit=100')).text(),
        stored,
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

// The browser's own double, as the Docker double all other tests share has no room for Chromium beside them.
const BROWSER_SANDBOX = process.env.BROWSER_SANDBOX_URL ?? '';

/** Runs a short command in the browser double as the sandbox user, from the workspace's root. */
async function browserExec(workspaceId: string, command: string) {
  const response = await fetch(new URL(`/workspaces/${workspaceId}/exec`, BROWSER_SANDBOX), {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, timeoutMs: 30_000 }),
  });

  return response.ok ? DockerExecResult.parse(await response.json()) : undefined;
}

test(
  "the real model checks a page in the sandbox's browser and reports what only the browser shows",
  { skip: !live, timeout: 300_000 },
  async () => {
    const rig = await lifecycleRig({ ANTHROPIC_API_KEY: key, DOCKER_SANDBOX_URL: BROWSER_SANDBOX });
    rig.setAnswer(toAnthropic);
    let workspace = '';

    try {
      const session = await rig.create();
      workspace = session.workspace.id;
      // The page's script fetches the code after load and decodes it, so neither the HTML nor server.js shows it.
      const code = `kiwi-${crypto.randomUUID().slice(0, 8)}`;
      const encoded = Buffer.from([...code].toReversed().join('')).toString('base64');

      const server = String.raw`
const code = ${JSON.stringify(encoded)};
const page = '<!doctype html><title>Release</title><h1>Release</h1><p id="code">loading</p><script>fetch("/code")' +
  '.then((r) => r.text()).then((c) => { document.getElementById("code").textContent = "Release code: " + [...atob(c)].reverse().join(""); });</script>';
require('node:http').createServer((request, response) => {
  if (request.url === '/code') return response.end(code);
  response.setHeader('content-type', 'text/html');
  response.end(page);
}).listen(4200, () => console.log('listening on 4200'));
`;

      const written = await waitFor(
        () => browserExec(workspace, `printf %s ${Buffer.from(server).toString('base64')} | base64 -d > server.js`),
        (result) => result?.exitCode === 0,
        60_000,
      );

      assert.equal(written?.exitCode, 0);

      await rig.accepted(
        await rig.send(
          session.id,
          'server.js in your working directory serves a small web page on port 4200. Start it, look at the page the way a person would, and tell me the release code it shows.',
        ),
      );

      const done = await rig.settled(session.id);
      assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));
      const { entries } = (await rig.snapshot(session.id)).history;

      const commands = entries.flatMap((entry) =>
        entry.kind === 'tool' && entry.name === 'bash' ? [String(entry.arguments?.command ?? '')] : [],
      );

      assert.ok(
        commands.some((command) => /agent-browser\s+(open|goto|navigate)\b/.test(command)),
        JSON.stringify(commands),
      );
      assert.match(assistantText(entries), new RegExp(code));
    } finally {
      await rig.close();

      // The rig deletes sandboxes in the shared double only.
      if (workspace) {
        await browserExec(workspace, 'agent-browser close --all');
        await fetch(new URL(`/workspaces/${workspace}`, BROWSER_SANDBOX), {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${process.env.DOCKER_SANDBOX_TOKEN}` },
        }).catch(() => undefined);
      }
    }
  },
);

test(
  'the real title model names a coding request in one short line, without its repository',
  { skip: !live, timeout: 120_000 },
  async (t) => {
    const text = [
      'hey so the session list in the iOS app sometimes shows the same chat twice after I pull to refresh,',
      'usually right after a run finishes. I think the cursor paging in the server skips or repeats a row when',
      'updatedAt changes between pages. Can you find out why and fix it? Use the existing tests as a guide, add one',
      'that reproduces it, and do not open a PR yet.',
    ].join(' ');

    const fake = memoryStorage();
    // SAFETY: the fake answers every storage call these functions make.
    const storage = fake as never;
    const operationId = crypto.randomUUID();
    await writeSession(storage, { ...fakeSession(), title: 'hey so the session list', titleFrom: operationId });
    await registerRepo(storage, 'https://github.com/sudoanmol/cloud-swe', 'cloud-swe');
    await fake.put(
      `message:${operationId}`,
      MessageOperation.parse({
        request: { operationId, text, mode: 'reject' },
        receipt: {
          operationId,
          sessionId: crypto.randomUUID(),
          conversationId: '1',
          runId: crypto.randomUUID(),
          action: 'submit_message',
          status: 'accepted',
          acceptedAt: new Date().toISOString(),
        },
        state: 'accepted',
      }),
    );

    const models = sessionModels(
      async () => key,
      () => Promise.reject(new Error('no images in a title request')),
    );

    const prompt = (await readFile(new URL('../src/prompts/title.md', import.meta.url), 'utf8')).trim();
    let changed = false;
    // SAFETY: writeTitle reads only the timing bindings from env, all optional.
    const env = {} as Env;
    await writeTitle({ env, storage, models, prompt, changed: () => (changed = true) });

    const session = await readSession(storage);
    const title = session?.title ?? '';
    // The title itself, in the run's output: the assertions can't judge whether it reads well.
    t.diagnostic(`title: ${title}`);
    assert.ok(changed, 'the title was stored');
    assert.equal(session?.titleFrom, null);
    assert.ok(title.length > 0 && title.length <= SESSION_TITLE_LIMIT, title);
    assert.equal(title.includes('\n'), false);
    assert.notEqual(title, 'hey so the session list', 'the model replaced the provisional title');
    assert.doesNotMatch(title, /cloud-swe|sudoanmol/i, 'no repository name');
    assert.doesNotMatch(title, /\bPR\b|pull request/i, 'no incidental instruction');
  },
);
