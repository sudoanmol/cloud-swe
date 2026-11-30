/**
 * Path: server/test/subagents.test.ts
 * Used by: pnpm test.
 * Purpose: The orchestrator's subagent tool without a repository: spawn refusals, status, steering and follow-ups to a worker, reports once each across a restart, a stuck worker command that blocks no other thread, and the replaced-sandbox notice for every thread.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { commandIdentity, commandProgress, runEnded, sandboxRun, waitFor } from './rig.ts';
import { reports, resultsOf, script, subagentCall, subagentOf, toolCall, userMessages } from './subagent-model.ts';

test(
  'a worker gets its task once, works at the sandbox root without the orchestrator-only tools, and reports once',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn helpers'))
        return [
          subagentCall({ action: 'spawn', name: 'helper', task: 'List your directory\nthen stop', worktree: false }),
          subagentCall({ action: 'spawn', name: 'Bad_Name', task: 'never runs' }),
          subagentCall({ action: 'spawn', name: 'helper', task: 'a second helper' }),
        ];

      if (request.orchestrator && request.last.includes('Status please'))
        return [subagentCall({ action: 'status', name: 'nobody' }), subagentCall({ action: 'status' })];

      if (!request.orchestrator && request.last.includes('List your directory'))
        return [
          toolCall('bash', { command: 'pwd; echo "compose=[$COMPOSE_PROJECT_NAME]"' }),
          subagentCall({ action: 'spawn', name: 'nested', task: 'never runs' }),
        ];

      return request.orchestrator ? 'Noted' : 'helper finished';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn helpers'));
      const helper = await subagentOf(rig, session.id, 'helper');
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length > 0,
      );
      await rig.settled(session.id);
      await waitFor(() => rig.thread(session.id, helper.id), runEnded);

      // One spawn of three succeeds; the refusals are plain tool results.
      const spawned = resultsOf(seen.find((request) => request.orchestrator && request.afterTools));
      assert.equal(spawned.length, 3);
      assert.match(spawned[0]?.output ?? '', /Started helper/);
      assert.match(spawned[1]?.output ?? '', /Invalid name/);
      assert.equal(spawned[1]?.isError, true);
      assert.match(spawned[2]?.output ?? '', /already named helper/);
      assert.equal((await rig.session(session.id)).threads.length, 2);

      // The worker has the coding tools and none of the orchestrator's or the user-facing ones.
      const worker = seen.filter((request) => !request.orchestrator);
      assert.ok(worker[0]?.tools.includes('bash'));

      for (const name of ['subagent', 'ask_user_question', 'request_network_secret', 'set_environment_variable'])
        assert.ok(!worker[0]?.tools.includes(name), `a worker has no ${name}`);

      // It runs at the sandbox root, outside any Compose project, and can't call subagent.
      const [listed, nested] = resultsOf(worker[1]);
      const root = (await sandboxRun(session.workspace.id, 'pwd')).output.trim();
      assert.ok(listed?.output.includes(`${root}\ncompose=[]`), listed?.output);
      assert.equal(nested?.isError, true);

      const stored = await rig.thread(session.id, helper.id);
      assert.equal(stored.kind, 'subagent');
      assert.equal(stored.parentThreadId, session.id);
      assert.equal(stored.title, 'List your directory');
      assert.equal(stored.cwd, null);
      assert.equal(stored.worktree, null);

      // The task arrives once, marked as the orchestrator's; the answer comes back once, marked as the worker's.
      const tasks = (await userMessages(rig, session.id, helper.id)).filter(({ from }) => from?.kind === 'task');
      assert.deepEqual(tasks, [
        { text: 'List your directory\nthen stop', from: { threadId: session.id, name: null, kind: 'task' } },
      ]);

      const reported = await reports(rig, session.id);
      assert.equal(reported.length, 1);
      assert.deepEqual(reported[0]?.from, { threadId: helper.id, name: 'helper', kind: 'report' });
      assert.match(reported[0]?.text ?? '', /^\[subagent helper answered\]\nhelper finished$/);

      await rig.accepted(await rig.send(session.id, 'Status please'));
      await rig.settled(session.id);

      const [unknown, status] = resultsOf(seen.findLast((request) => request.orchestrator && request.afterTools)).slice(
        -2,
      );

      assert.equal(unknown?.isError, true);
      assert.equal(unknown?.output, 'No subagent is named nobody.');
      assert.equal(status?.output, 'helper: completed; no worktree, at the sandbox root');
    } finally {
      await rig.close();
    }
  },
);

test(
  'steers to a busy worker join its run and are reported once, and a follow-up waits for its answer',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn worker'))
        return [subagentCall({ action: 'spawn', name: 'w', task: 'Long task', worktree: false })];

      if (request.orchestrator && request.last.includes('Message it'))
        return [
          subagentCall({ action: 'send', to: 'w', message: 'steer one' }),
          subagentCall({ action: 'send', to: 'w', message: 'steer two' }),
          subagentCall({ action: 'send', to: 'w', message: 'queued later', mode: 'followUp' }),
        ];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Long task')) return [toolCall('bash', { command: 'sleep 4; echo slept' })];

      return request.last.includes('queued later') ? 'answer B' : 'answer A';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn worker'));
      const worker = await subagentOf(rig, session.id, 'w');
      // The worker is in its command, so both steers reach it at the next step.
      await waitFor(() => rig.requests('POST', /\/commands$/).find(({ body }) => body.includes('sleep 4')));
      await rig.settled(session.id);
      await rig.accepted(await rig.send(session.id, 'Message it'));

      const found = await waitFor(
        () => reports(rig, session.id),
        (all) => all.length >= 2,
      );

      await waitFor(() => rig.thread(session.id, worker.id), runEnded);
      await rig.settled(session.id);

      // Task and both steers ended in one answer, reported once; the follow-up got an answer of its own.
      assert.deepEqual(
        (await reports(rig, session.id)).map(({ text }) => text),
        ['[subagent w answered]\nanswer A', '[subagent w answered]\nanswer B'],
      );
      assert.equal(found.length, 2);

      // The first request after the command carries both steers.
      const steered = seen.find((request) => !request.orchestrator && request.body.includes('slept'));
      assert.ok(steered?.body.includes('steer one') && steered.body.includes('steer two'));
      assert.ok(!steered?.body.includes('queued later'), 'a follow-up waits for the answer');

      const sent = (await userMessages(rig, session.id, worker.id)).filter(({ from }) => from?.kind === 'message');
      assert.deepEqual(sent.map(({ text }) => text).toSorted(), ['queued later', 'steer one', 'steer two']);
    } finally {
      await rig.close();
    }
  },
);

test('a restart while a worker runs delivers its task once and its report once', { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig();

  script(rig, (request) => {
    if (request.orchestrator && request.last.includes('Spawn slow'))
      return [subagentCall({ action: 'spawn', name: 'slow', task: 'Slow task', worktree: false })];

    if (request.orchestrator) return 'Noted';

    return request.last.includes('Slow task')
      ? [toolCall('bash', { command: 'sleep 3; echo slept' })]
      : 'slow finished';
  });

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Spawn slow'));
    const worker = await subagentOf(rig, session.id, 'slow');

    const started = await waitFor(() =>
      rig.requests('POST', /\/commands$/).find(({ body }) => body.includes('sleep 3')),
    );

    await waitFor(() => commandProgress(commandIdentity(started.body)));

    // The list row counts the worker while it runs.
    const listed = ListSessionsResponse.parse(await (await rig.api('/v1/sessions')).json()).sessions[0];
    assert.equal(listed?.activeSubagents, 1);

    await rig.restart();
    await waitFor(
      () => reports(rig, session.id),
      (found) => found.length > 0,
    );
    await waitFor(() => rig.thread(session.id, worker.id), runEnded);
    await rig.settled(session.id);

    const tasks = (await userMessages(rig, session.id, worker.id)).filter(({ from }) => from?.kind === 'task');
    assert.equal(tasks.length, 1);
    assert.deepEqual(
      (await reports(rig, session.id)).map(({ text }) => text),
      ['[subagent slow answered]\nslow finished'],
    );
    assert.equal(rig.requests('POST', /\/commands$/).filter(({ body }) => body.includes('sleep 3')).length, 1);
  } finally {
    await rig.close();
  }
});

test(
  "a worker's command of unknown outcome blocks neither the orchestrator's nor a sibling's tools",
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    // A stop request can't reach the stuck worker's command, so its outcome stays unknown.
    rig.setIntercept((request) =>
      request.path.endsWith('/file') && request.method !== 'GET' && request.body.includes('.cancel')
        ? new Response('unavailable', { status: 503 })
        : undefined,
    );

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn stuck'))
        return [subagentCall({ action: 'spawn', name: 'stuck', task: 'Stuck task', worktree: false })];

      if (request.orchestrator && request.last.includes('Keep working'))
        return [
          toolCall('write', { path: 'primary.txt', content: 'written' }),
          toolCall('bash', { command: 'echo primary-ok' }),
          subagentCall({ action: 'spawn', name: 'sibling', task: 'Sibling task', worktree: false }),
        ];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Stuck task')) return [toolCall('bash', { command: 'sleep 60' })];

      if (request.last.includes('Sibling task')) return [toolCall('bash', { command: 'echo sibling-ok' })];

      return 'done';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn stuck'));
      const stuck = await subagentOf(rig, session.id, 'stuck');

      const started = await waitFor(() =>
        rig.requests('POST', /\/commands$/).find(({ body }) => body.includes('sleep 60')),
      );

      await waitFor(() => commandProgress(commandIdentity(started.body)));
      await rig.settled(session.id);

      const { run } = await rig.thread(session.id, stuck.id);
      assert.equal(run.kind, 'running');

      const cancelled = await rig.api(rig.conversation(session.id, stuck.activeConversationId) + '/cancel', {
        operationId: crypto.randomUUID(),
        runId: 'runId' in run ? run.runId : '',
      });

      assert.equal(cancelled.status, 503, await cancelled.clone().text());
      assert.equal((await rig.thread(session.id, stuck.id)).run.kind, 'uncertain');

      await rig.accepted(await rig.send(session.id, 'Keep working'));
      const sibling = await subagentOf(rig, session.id, 'sibling');
      await waitFor(() => rig.thread(session.id, sibling.id), runEnded);
      await rig.settled(session.id);

      const [write, bash, spawn] = resultsOf(
        seen.find((request) => request.orchestrator && request.body.includes('Started sibling')),
      ).slice(-3);

      assert.equal(write?.isError, false, write?.output);
      assert.match(bash?.output ?? '', /primary-ok/);
      assert.match(spawn?.output ?? '', /Started sibling/);

      const siblingRan = seen.find((request) => !request.orchestrator && request.body.includes('sibling-ok'));
      assert.ok(siblingRan, 'the sibling ran its command');
      assert.equal((await rig.thread(session.id)).run.kind, 'completed');
      assert.equal((await rig.thread(session.id, stuck.id)).run.kind, 'uncertain');
    } finally {
      await rig.close();
    }
  },
);

const NOTICE = 'Your previous sandbox was deleted after a long period of inactivity';

test('a replaced sandbox gives every thread its notice once', { timeout: 120_000 }, async () => {
  const rig = await lifecycleRig({ SANDBOX_DELETE_AFTER_DAYS: '0.0001' });

  const seen = script(rig, (request) => {
    if (request.orchestrator && request.last.includes('Spawn one'))
      return [subagentCall({ action: 'spawn', name: 'one', task: 'First task', worktree: false })];

    if (request.orchestrator && request.last.includes('Ask one again'))
      return [subagentCall({ action: 'send', to: 'one', message: 'Second task' })];

    return request.orchestrator ? 'Noted' : 'one finished';
  });

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'Spawn one'));
    const one = await subagentOf(rig, session.id, 'one');
    await waitFor(
      () => reports(rig, session.id),
      (found) => found.length === 1,
    );
    await rig.settled(session.id);

    await waitFor(
      () => rig.boxState(session.workspace.id),
      (state) => state === 'deleted',
      60_000,
    );
    await waitFor(
      () => rig.session(session.id),
      (current) => current.workspace.state === 'deleted',
    );

    await rig.accepted(await rig.send(session.id, 'Ask one again'));
    await waitFor(
      () => reports(rig, session.id),
      (found) => found.length === 2,
    );
    await rig.settled(session.id);

    // Each thread's newest request holds the notice exactly once.
    const told = (orchestrator: boolean) =>
      (seen.findLast((request) => request.orchestrator === orchestrator)?.body ?? '').split(NOTICE).length - 1;

    assert.equal(told(true), 1, 'the orchestrator is told once');
    assert.equal(told(false), 1, 'the worker is told once');

    for (const thread of (await rig.session(session.id)).threads) {
      assert.equal(thread.cwd, null);
      assert.equal(thread.worktree, null);
    }

    assert.equal((await rig.thread(session.id, one.id)).run.kind, 'completed');
  } finally {
    await rig.close();
  }
});

test(
  'past four working workers, a spawn and a send that would wake an idle one are refused',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    const held = new Map<string, () => void>();
    const hold = (name: string) => new Promise<void>((resolve) => held.set(name, resolve));
    const gates = new Map(['w1', 'w2', 'w3', 'w4', 'w5'].map((name) => [name, hold(name)]));

    const seen = script(rig, async (request) => {
      if (request.orchestrator && request.last.includes('Spawn five'))
        return ['w1', 'w2', 'w3', 'w4', 'w5'].map((name) =>
          subagentCall({ action: 'spawn', name, task: `Task of ${name}`, worktree: false }),
        );

      if (request.orchestrator && request.last.includes('Spawn again'))
        return [subagentCall({ action: 'spawn', name: 'w5', task: 'Task of w5', worktree: false })];

      if (request.orchestrator && request.last.includes('Wake w1'))
        return [subagentCall({ action: 'send', to: 'w1', message: 'more' })];

      if (request.orchestrator) return 'Noted';
      const name = /Task of (w\d)/.exec(request.last)?.[1];

      if (name) await gates.get(name);

      return `${name ?? 'someone'} done`;
    });

    const lastResults = () => resultsOf(seen.findLast((request) => request.orchestrator && request.afterTools));

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn five'));
      await rig.settled(session.id);
      const spawned = lastResults().slice(-5);
      assert.equal(spawned.filter(({ isError }) => !isError).length, 4);
      assert.match(spawned.find(({ isError }) => isError)?.output ?? '', /4 subagents are already working/);

      // One finishes, so a fifth fits; the finished one can't be woken while four work.
      held.get('w1')?.();
      const w1 = await subagentOf(rig, session.id, 'w1');
      await waitFor(() => rig.thread(session.id, w1.id), runEnded);
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1,
      );
      await rig.settled(session.id);
      await rig.accepted(await rig.send(session.id, 'Spawn again'));
      await rig.settled(session.id);
      assert.match(lastResults().at(-1)?.output ?? '', /Started w5/);

      await rig.accepted(await rig.send(session.id, 'Wake w1'));
      await rig.settled(session.id);
      assert.match(lastResults().at(-1)?.output ?? '', /4 subagents are already working/);
    } finally {
      for (const release of held.values()) release();
      await rig.close();
    }
  },
);

test(
  'sends in one tool round can’t wake more idle workers than the cap leaves room for',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const quick = ['w1', 'w2', 'w3', 'w4'];

    const seen = script(rig, async (request) => {
      if (request.orchestrator && request.last.includes('Spawn four'))
        return quick.map((name) => subagentCall({ action: 'spawn', name, task: 'Quick task', worktree: false }));

      if (request.orchestrator && request.last.includes('Spawn two'))
        return ['w5', 'w6'].map((name) => subagentCall({ action: 'spawn', name, task: 'Held task', worktree: false }));

      if (request.orchestrator && request.last.includes('Wake four'))
        return quick.map((to) => subagentCall({ action: 'send', to, message: 'Held message' }));

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Held')) await held;

      return 'done';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn four'));
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 4,
      );
      await rig.settled(session.id);
      await rig.accepted(await rig.send(session.id, 'Spawn two'));
      await rig.settled(session.id);

      // Two work and four are idle: each send alone would fit, and together only two do.
      await rig.accepted(await rig.send(session.id, 'Wake four'));
      await rig.settled(session.id);
      const sent = resultsOf(seen.findLast((request) => request.orchestrator && request.afterTools)).slice(-4);
      assert.equal(sent.filter(({ isError }) => !isError).length, 2, JSON.stringify(sent));

      for (const refused of sent.filter(({ isError }) => isError))
        assert.match(refused.output, /4 subagents are already working/);
    } finally {
      release();
      await rig.close();
    }
  },
);
