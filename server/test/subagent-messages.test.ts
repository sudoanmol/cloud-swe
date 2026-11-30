/**
 * Path: server/test/subagent-messages.test.ts
 * Used by: pnpm test.
 * Purpose: What workers say to each other and share: message_agent with and without a reply, its cap and its absence from the primary, the shared todo list and status, a user's message to a worker reported to its parent once, and a restart while a reply is on its way.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Entry } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { commandIdentity, commandProgress, runEnded, waitFor } from './rig.ts';
import { reports, resultsOf, script, subagentCall, subagentOf, toolCall, userMessages } from './subagent-model.ts';

const messageAgent = (args: Record<string, string | boolean>) => toolCall('message_agent', args);

const notices = (entries: readonly Entry[]) =>
  entries.filter((entry) => entry.kind === 'native' && entry.nativeKind === 'cloud-swe.notice').length;

const texts = (found: readonly { text: string }[]) => found.map(({ text }) => text).toSorted();

test(
  'message_agent delivers once without a reply, brings one reply back with expectReply, and only workers have it',
  { timeout: 180_000 },
  async () => {
    const rig = await lifecycleRig();

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn b'))
        return [subagentCall({ action: 'spawn', name: 'b', task: 'Task b', worktree: false })];

      if (request.orchestrator && request.last.includes('Spawn a and c'))
        return ['a', 'c'].map((name) => subagentCall({ action: 'spawn', name, task: `Task ${name}`, worktree: false }));

      if (request.orchestrator) return '42';

      if (request.last.includes('Task a') && !request.afterTools)
        return [
          messageAgent({ to: 'parent', message: 'hello parent' }),
          messageAgent({ to: 'b', message: 'hello b' }),
          messageAgent({ to: 'nobody', message: 'lost' }),
        ];

      if (request.last.includes('Task c') && !request.afterTools)
        return [
          messageAgent({ to: 'parent', message: 'question parent?', expectReply: true }),
          messageAgent({ to: 'b', message: 'question b?', expectReply: true }),
        ];

      if (request.last.includes('Task b')) return 'b ready';

      if (request.last.includes('hello b') || request.last.includes('question b?')) return 'b says 7';

      if (request.afterTools) return request.body.includes('hello parent') ? 'a done' : 'c waiting';

      return 'c thanks';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn b'));
      const b = await subagentOf(rig, session.id, 'b');
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1,
      );
      await rig.settled(session.id);

      await rig.accepted(await rig.send(session.id, 'Spawn a and c'));
      const a = await subagentOf(rig, session.id, 'a');
      const c = await subagentOf(rig, session.id, 'c');
      await waitFor(
        () => reports(rig, session.id, c.id),
        (found) => found.length === 2,
        60_000,
      );

      // c goes on once it has its replies, and its parent hears that answer too.
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.some(({ text }) => text.endsWith('c thanks')),
      );

      for (const thread of [a, b, c]) await waitFor(() => rig.thread(session.id, thread.id), runEnded);
      await rig.settled(session.id);

      // Each message reached its receiver once, marked as the sender's.
      const toParent = (await userMessages(rig, session.id, session.id)).filter(({ from }) => from?.kind === 'message');

      assert.deepEqual(
        toParent.map(({ text, from }) => ({ text, name: from?.name })).toSorted((x, y) => x.text.localeCompare(y.text)),
        [
          { text: 'hello parent', name: 'a' },
          { text: 'question parent?', name: 'c' },
        ],
      );

      const toB = (await userMessages(rig, session.id, b.id)).filter(({ from }) => from?.kind === 'message');
      assert.deepEqual(texts(toB), ['hello b', 'question b?']);
      assert.deepEqual(toB.find(({ text }) => text === 'hello b')?.from, {
        threadId: a.id,
        name: 'a',
        kind: 'message',
      });

      // Nothing comes back for a plain message; each expected reply comes back once.
      assert.deepEqual(await reports(rig, session.id, a.id), []);
      assert.deepEqual(texts(await reports(rig, session.id, c.id)), [
        '[subagent b answered]\nb says 7',
        '[the orchestrator answered]\n42',
      ]);

      const fromParent = (await reports(rig, session.id, c.id)).find(({ from }) => from?.name === null);
      assert.deepEqual(fromParent?.from, { threadId: session.id, name: null, kind: 'report' });

      // The parent hears each worker's task answer once and what c said after its replies (one answer per reply that
      // started a turn of its own), and none of b's answers to the workers.
      assert.deepEqual(
        [...new Set(texts(await reports(rig, session.id)))],
        [
          '[subagent a answered]\na done',
          '[subagent b answered]\nb ready',
          '[subagent c answered]\nc thanks',
          '[subagent c answered]\nc waiting',
        ],
      );

      const unknown = resultsOf(seen.find((request) => !request.orchestrator && request.body.includes('lost'))).at(-1);
      assert.equal(unknown?.isError, true);
      assert.match(unknown?.output ?? '', /No agent is nobody/);

      // Only workers are offered it.
      assert.ok(seen.filter((request) => request.orchestrator).every(({ tools }) => !tools.includes('message_agent')));
      assert.ok(seen.filter((request) => !request.orchestrator).every(({ tools }) => tools.includes('message_agent')));
    } finally {
      await rig.close();
    }
  },
);

test('a worker can’t use message_agent to start an idle worker while four work', { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));

  const seen = script(rig, async (request) => {
    if (request.orchestrator && request.last.includes('Spawn idle'))
      return [subagentCall({ action: 'spawn', name: 'idle', task: 'Idle task', worktree: false })];

    if (request.orchestrator && request.last.includes('Spawn four'))
      return ['w1', 'w2', 'w3', 'w4'].map((name) =>
        subagentCall({ action: 'spawn', name, task: `Busy task ${name}`, worktree: false }),
      );

    if (request.orchestrator) return 'Noted';

    if (request.last.includes('Idle task')) return 'idle done';

    if (request.last.includes('Busy task w1') && !request.afterTools)
      return [messageAgent({ to: 'idle', message: 'wake up' })];
    await held;

    return 'busy done';
  });

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Spawn idle'));
    const idle = await subagentOf(rig, session.id, 'idle');
    await waitFor(
      () => reports(rig, session.id),
      (found) => found.length === 1,
    );
    await rig.settled(session.id);

    await rig.accepted(await rig.send(session.id, 'Spawn four'));

    const refused = await waitFor(() =>
      resultsOf(
        seen.find((request) => !request.orchestrator && request.afterTools && request.body.includes('wake up')),
      ).at(-1),
    );

    assert.equal(refused.isError, true);
    assert.match(refused.output, /4 subagents are already working/);
    assert.equal((await userMessages(rig, session.id, idle.id)).length, 1);
  } finally {
    release();
    await rig.close();
  }
});

test(
  'a worker’s todos land on its parent’s list, owned by it, on the parent’s stream while the parent is idle, and in status',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    let start = () => {};
    const parentIdle = new Promise<void>((resolve) => (start = resolve));

    const seen = script(rig, async (request) => {
      if (request.orchestrator && request.last.includes('Spawn'))
        return [subagentCall({ action: 'spawn', name: 'w', task: 'Plan the work', worktree: false })];

      if (request.orchestrator && request.last.includes('Status')) return [subagentCall({ action: 'status' })];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Plan the work')) {
        await parentIdle;

        return [toolCall('todo', { action: 'create', subject: 'Write tests' })];
      }

      if (request.last.includes('Created #1'))
        return [toolCall('todo', { action: 'update', id: 1, status: 'in_progress' })];

      return request.last.includes('Updated #1') ? [toolCall('bash', { command: 'sleep 30; echo slept-w' })] : 'done';
    });

    const session = await rig.create();
    const stream = await rig.events(session.id);

    try {
      await rig.accepted(await rig.send(session.id, 'Spawn'));
      const worker = await subagentOf(rig, session.id, 'w');
      const parent = await rig.settled(session.id);
      const asked = seen.filter((request) => request.orchestrator).length;
      start();

      const shown = await stream.until(({ thread }) => thread.todos.some((todo) => todo.status === 'in_progress'));

      assert.deepEqual(
        shown.thread.todos.map(({ id, subject, status, owner }) => ({ id, subject, status, owner })),
        [{ id: 1, subject: 'Write tests', status: 'in_progress', owner: 'w' }],
      );
      assert.equal(shown.thread.run.kind, 'completed');
      assert.deepEqual(shown.thread.run, parent.run);
      assert.equal(seen.filter((request) => request.orchestrator).length, asked);
      assert.deepEqual((await rig.thread(session.id, worker.id)).todos, shown.thread.todos);

      const started = await waitFor(() =>
        rig.requests('POST', /\/commands$/).find(({ body }) => body.includes('slept-w')),
      );

      await waitFor(() => commandProgress(commandIdentity(started.body)));
      await rig.accepted(await rig.send(session.id, 'Status'));
      await rig.settled(session.id);

      assert.equal(
        resultsOf(seen.findLast((request) => request.orchestrator && request.afterTools)).at(-1)?.output,
        'w: running; no worktree, at the sandbox root\n  running bash `sleep 30; echo slept-w`\n  todo #1 [in_progress] Write tests',
      );
    } finally {
      await stream.close();
      await rig.close();
    }
  },
);

test(
  'a user’s message to a worker reaches its parent once as a notice, starting no run, and once in total when the parent waits too',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn'))
        return [subagentCall({ action: 'spawn', name: 'w', task: 'First task', worktree: false })];

      if (request.orchestrator && request.last.includes('Send work'))
        return [subagentCall({ action: 'send', to: 'w', message: 'Work' })];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Hey w')) return 'hi user';

      // The user's steer may be the newest message after the command, so the command's output decides.
      if (request.body.includes('slept-w')) return 'worked';

      return request.last.includes('Work') ? [toolCall('bash', { command: 'sleep 4; echo slept-w' })] : 'w done';
    });

    const orchestratorAsked = () => seen.filter((request) => request.orchestrator).length;

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn'));
      const worker = await subagentOf(rig, session.id, 'w');
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1,
      );
      await waitFor(() => rig.thread(session.id, worker.id), runEnded);
      const idle = await rig.settled(session.id);
      const asked = orchestratorAsked();

      await rig.accepted(await rig.send(session.id, 'Hey w', undefined, undefined, worker.activeConversationId));
      await waitFor(
        async () => notices((await rig.history(session.id)).entries),
        (count) => count === 1,
      );
      await waitFor(() => rig.thread(session.id, worker.id), runEnded);
      assert.equal(orchestratorAsked(), asked);
      assert.deepEqual((await rig.thread(session.id)).run, idle.run);

      // The user steers the worker while the parent's own message to it runs: one answer, told once.
      await rig.accepted(await rig.send(session.id, 'Send work'));
      await waitFor(() => rig.requests('POST', /\/commands$/).find(({ body }) => body.includes('slept-w')));
      const steer = { operationId: crypto.randomUUID(), text: 'User steer', mode: 'steer' };
      await rig.accepted(await rig.api(rig.conversation(session.id, worker.activeConversationId) + '/messages', steer));
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 2,
      );
      await waitFor(() => rig.thread(session.id, worker.id), runEnded);
      await rig.settled(session.id);
      await rig.accepted(await rig.send(session.id, 'Check'));
      await rig.settled(session.id);

      const body = seen.findLast((request) => request.orchestrator)?.body ?? '';
      const count = (text: string) => body.split(text).length - 1;
      assert.equal(count('[the user messaged subagent w directly]\\n[subagent w answered]\\nhi user'), 1);
      assert.equal(count('[subagent w answered]\\nworked'), 1);
      assert.equal(count('[the user messaged subagent w directly]'), 1);
      assert.equal(notices((await rig.history(session.id)).entries), 1);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a restart while a reply is on its way delivers the question once, the reply once and the answer after it once',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    let reached = false;
    let restarted = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));

    script(rig, async (request) => {
      if (request.orchestrator && request.last.includes('Spawn'))
        return [subagentCall({ action: 'spawn', name: 'c', task: 'Ask a question', worktree: false })];

      if (request.orchestrator && request.last.includes('question?')) {
        if (!restarted) {
          reached = true;
          await held;
        }

        return '42';
      }

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Ask a question') && !request.afterTools)
        return [messageAgent({ to: 'parent', message: 'question?', expectReply: true })];

      return request.afterTools ? 'c waiting' : 'c thanks';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn'));
      const asker = await subagentOf(rig, session.id, 'c');
      await waitFor(() => reached || undefined);
      restarted = true;
      await rig.restart();
      release();

      await waitFor(
        () => reports(rig, session.id, asker.id),
        (found) => found.length === 1,
        60_000,
      );
      // The worker goes on with the reply, and its parent hears that answer as well as the first.
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 2,
        60_000,
      );
      await waitFor(() => rig.thread(session.id, asker.id), runEnded);
      await rig.settled(session.id);

      const asked = (await userMessages(rig, session.id, session.id)).filter(({ from }) => from?.kind === 'message');
      assert.deepEqual(texts(asked), ['question?']);
      assert.deepEqual(texts(await reports(rig, session.id, asker.id)), ['[the orchestrator answered]\n42']);
      assert.deepEqual(texts(await reports(rig, session.id)), [
        '[subagent c answered]\nc thanks',
        '[subagent c answered]\nc waiting',
      ]);
    } finally {
      release();
      await rig.close();
    }
  },
);

test(
  'one answer of a worker to its parent and to a sibling that asked is reported to each of them once',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn w'))
        return [subagentCall({ action: 'spawn', name: 'w', task: 'Long task', worktree: false })];

      if (request.orchestrator && request.last.includes('Ask both'))
        return [
          subagentCall({ action: 'spawn', name: 'x', task: 'Ask w', worktree: false }),
          subagentCall({ action: 'send', to: 'w', message: 'parent asks' }),
        ];

      if (request.orchestrator) return 'Noted';

      // Only w's transcript holds its task.
      if (request.body.includes('Long task'))
        return request.last.includes('Long task')
          ? [toolCall('bash', { command: 'sleep 8; echo slept' })]
          : 'one answer';

      if (request.last.includes('Ask w')) return [messageAgent({ to: 'w', message: 'x asks', expectReply: true })];

      return request.afterTools ? 'x waiting' : 'x thanks';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn w'));
      const w = await subagentOf(rig, session.id, 'w');
      await waitFor(() => rig.requests('POST', /\/commands$/).find(({ body }) => body.includes('sleep 8')));
      await rig.settled(session.id);

      // w is in its command, so its parent's steer and x's reach it at the same step and end in the same answer.
      await rig.accepted(await rig.send(session.id, 'Ask both'));
      const x = await subagentOf(rig, session.id, 'x');
      await waitFor(
        () => reports(rig, session.id, x.id),
        (found) => found.length === 1,
        60_000,
      );
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 3,
      );

      for (const thread of [w, x]) await waitFor(() => rig.thread(session.id, thread.id), runEnded);
      await rig.settled(session.id);

      const steered = seen.find((request) => !request.orchestrator && request.body.includes('slept'));
      assert.ok(steered?.body.includes('parent asks') && steered.body.includes('x asks'), 'both joined one step');

      assert.deepEqual(texts(await reports(rig, session.id, x.id)), ['[subagent w answered]\none answer']);
      // x's answer once it had w's is its parent's to hear too.
      assert.deepEqual(texts(await reports(rig, session.id)), [
        '[subagent w answered]\none answer',
        '[subagent x answered]\nx thanks',
        '[subagent x answered]\nx waiting',
      ]);
    } finally {
      await rig.close();
    }
  },
);
