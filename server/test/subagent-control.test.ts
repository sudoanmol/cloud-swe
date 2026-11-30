/**
 * Path: server/test/subagent-control.test.ts
 * Used by: pnpm test.
 * Purpose: Stopping workers: the subagent tool's stop, a parent's cancel with and without its subagents, a restart in the middle of a stop, and the rewind rules for workers and their parent.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, CancelRunResponse } from '@cloud-swe/protocol';

import { lifecycleRig } from './lifecycle-rig.ts';
import { commandIdentity, commandProgress, runEnded, waitFor } from './rig.ts';
import { reports, resultsOf, script, subagentCall, subagentOf, toolCall } from './subagent-model.ts';

type Rig = Awaited<ReturnType<typeof lifecycleRig>>;

/** The supervisor's progress of the one command whose script holds `marker`, once it has started. */
async function command(rig: Rig, marker: string) {
  const started = await waitFor(() => rig.requests('POST', /\/commands$/).find(({ body }) => body.includes(marker)));
  const identity = commandIdentity(started.body);
  await waitFor(() => commandProgress(identity));

  return identity;
}

const cancelledCommand = async (identity: ReturnType<typeof commandIdentity>) =>
  waitFor(
    () => commandProgress(identity),
    (progress) => progress?.kind === 'exited' && progress.termination === 'cancelled',
  );

const runIdOf = (run: { kind: string; runId?: string }) => run.runId ?? '';

test(
  'stop interrupts one worker’s command and leaves it ready for a send; stop * stops every worker',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    const seen = script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn two'))
        return ['a', 'b'].map((name) => subagentCall({ action: 'spawn', name, task: `Task ${name}`, worktree: false }));

      if (request.orchestrator && request.last.includes('Stop all'))
        return [subagentCall({ action: 'stop', name: '*' })];

      if (request.orchestrator && request.last.includes('Stop a')) return [subagentCall({ action: 'stop', name: 'a' })];

      if (request.orchestrator && request.last.includes('Again a'))
        return [subagentCall({ action: 'send', to: 'a', message: 'Again' })];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Again')) return 'a again';

      const name = /Task (a|b)/.exec(request.last)?.[1];

      return name && !request.afterTools ? [toolCall('bash', { command: `sleep 30; echo slept-${name}` })] : 'done';
    });

    const lastResult = () => resultsOf(seen.findLast((request) => request.orchestrator && request.afterTools)).at(-1);

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn two'));
      const a = await subagentOf(rig, session.id, 'a');
      const b = await subagentOf(rig, session.id, 'b');
      const aCommand = await command(rig, 'slept-a');
      const bCommand = await command(rig, 'slept-b');
      await rig.settled(session.id);

      await rig.accepted(await rig.send(session.id, 'Stop a'));
      await rig.settled(session.id);
      assert.equal(lastResult()?.output, 'Stopped a.');
      assert.equal((await rig.thread(session.id, a.id)).run.kind, 'cancelled');
      await cancelledCommand(aCommand);
      assert.equal((await commandProgress(bCommand))?.kind, 'running');
      assert.equal((await rig.thread(session.id, b.id)).run.kind, 'running');

      // The stopped worker takes a new message, and only its new answer is reported.
      await rig.accepted(await rig.send(session.id, 'Again a'));
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1,
      );
      await rig.settled(session.id);

      await rig.accepted(await rig.send(session.id, 'Stop all'));
      await rig.settled(session.id);
      assert.equal(lastResult()?.output, 'a was not running.\nStopped b.');
      await cancelledCommand(bCommand);
      assert.equal((await rig.thread(session.id, b.id)).run.kind, 'cancelled');

      assert.deepEqual(
        (await reports(rig, session.id)).map(({ text }) => text),
        ['[subagent a answered]\na again'],
      );
      assert.equal(rig.requests('POST', /\/commands$/).filter(({ body }) => body.includes('sleep 30')).length, 2);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a parent’s cancel leaves its workers running unless it includes them, and is unconfirmed until each one stopped',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Go'))
        return [
          subagentCall({ action: 'spawn', name: 'w', task: 'Worker task', worktree: false }),
          toolCall('bash', { command: 'sleep 30; echo slept-parent' }),
        ];

      if (request.orchestrator) return 'Noted';

      return request.afterTools ? 'done' : [toolCall('bash', { command: 'sleep 30; echo slept-worker' })];
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Go'));
      const worker = await subagentOf(rig, session.id, 'w');
      const parentCommand = await command(rig, 'slept-parent');
      const workerCommand = await command(rig, 'slept-worker');

      const cancel = (body: Record<string, string | boolean>) =>
        rig.api(rig.conversation(session.id) + '/cancel', body);

      const { run } = await rig.thread(session.id);

      // Only the parent's own run stops.
      const own = await cancel({ operationId: crypto.randomUUID(), runId: runIdOf(run) });
      assert.equal(own.status, 202, await own.clone().text());
      await cancelledCommand(parentCommand);
      assert.equal((await rig.thread(session.id)).run.kind, 'cancelled');
      assert.equal((await commandProgress(workerCommand))?.kind, 'running');
      assert.equal((await rig.thread(session.id, worker.id)).run.kind, 'running');

      // With its subagents, though its own run has ended. The worker's command can't be stopped at first.
      rig.setIntercept((request) =>
        request.path.endsWith('/file') &&
        request.method !== 'GET' &&
        request.body.includes('.cancel') &&
        request.body.includes(workerCommand.operationId)
          ? new Response('unavailable', { status: 503 })
          : undefined,
      );

      const all = { operationId: crypto.randomUUID(), runId: runIdOf(run), includeSubagents: true };
      const unconfirmed = await cancel(all);
      assert.equal(unconfirmed.status, 503);
      assert.equal(ApiError.parse(await unconfirmed.json()).error.code, 'cancel_unconfirmed');

      // Its receipt says the same until every worker stopped.
      const receipt = () => rig.api(`/v1/sessions/${session.id}/operations/${all.operationId}`);
      assert.equal(ApiError.parse(await (await receipt()).json()).error.code, 'cancel_unconfirmed');

      rig.setIntercept(() => undefined);
      const confirmed = await cancel(all);
      assert.equal(confirmed.status, 202, await confirmed.clone().text());
      assert.equal(CancelRunResponse.parse(await confirmed.json()).operationId, all.operationId);
      assert.equal(CancelRunResponse.parse(await (await receipt()).json()).operationId, all.operationId);
      await cancelledCommand(workerCommand);
      await waitFor(() => rig.thread(session.id, worker.id), runEnded);
      assert.equal((await rig.thread(session.id, worker.id)).run.kind, 'cancelled');
      assert.deepEqual(await reports(rig, session.id), []);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a restart in the middle of a stop leaves the worker stopped once, with nothing reported, and ready for a send',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    let stopping = false;

    script(rig, (request) => {
      if (request.orchestrator && request.last.includes('Spawn'))
        return [subagentCall({ action: 'spawn', name: 'w', task: 'Worker task', worktree: false })];

      if (request.orchestrator && request.last.includes('Stop w')) return [subagentCall({ action: 'stop', name: 'w' })];

      if (request.orchestrator && request.last.includes('Again w'))
        return [subagentCall({ action: 'send', to: 'w', message: 'Again' })];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Again')) return 'w again';

      return request.afterTools ? 'done' : [toolCall('bash', { command: 'sleep 30; echo slept-worker' })];
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn'));
      const worker = await subagentOf(rig, session.id, 'w');
      const workerCommand = await command(rig, 'slept-worker');
      await rig.settled(session.id);

      // The stop's interruption of the command never answers; the Worker restarts while it waits.
      rig.setIntercept(async (request) => {
        if (!(request.path.endsWith('/file') && request.method !== 'GET' && request.body.includes('.cancel')))
          return undefined;
        stopping = true;
        await new Promise((resolve) => setTimeout(resolve, 5000));

        return new Response('unavailable', { status: 503 });
      });

      await rig.accepted(await rig.send(session.id, 'Stop w'));
      await waitFor(() => stopping || undefined);
      rig.setIntercept(() => undefined);
      await rig.restart();

      await waitFor(() => rig.thread(session.id, worker.id), runEnded, 60_000);
      await rig.settled(session.id);
      await waitFor(
        () => commandProgress(workerCommand),
        (progress) => progress?.kind === 'exited',
      );

      await rig.accepted(await rig.send(session.id, 'Again w'));
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1,
      );
      await rig.settled(session.id);

      assert.deepEqual(
        (await reports(rig, session.id)).map(({ text }) => text),
        ['[subagent w answered]\nw again'],
      );
      assert.equal(rig.requests('POST', /\/commands$/).filter(({ body }) => body.includes('slept-worker')).length, 1);
    } finally {
      await rig.close();
    }
  },
);

test(
  'a worker’s conversation is never rewound, its parent rewinds once its workers are idle, and they still answer it',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));

    const seen = script(rig, async (request) => {
      if (request.orchestrator && request.last.includes('Spawn'))
        return [subagentCall({ action: 'spawn', name: 'w', task: 'Worker task', worktree: false })];

      if (request.orchestrator && request.last.includes('Ask w again'))
        return [subagentCall({ action: 'send', to: 'w', message: 'Second' })];

      if (request.orchestrator && request.last.includes('Make w sleep'))
        return [subagentCall({ action: 'send', to: 'w', message: 'Sleep' })];

      if (request.orchestrator) return 'Noted';

      if (request.last.includes('Sleep')) return [toolCall('bash', { command: 'sleep 30; echo slept-again' })];

      if (request.last.includes('Second')) return 'second answer';

      await held;

      return 'first answer';
    });

    try {
      const session = await rig.create();
      await rig.accepted(await rig.send(session.id, 'Spawn'));
      const worker = await subagentOf(rig, session.id, 'w');
      await rig.settled(session.id);
      await waitFor(
        () => rig.thread(session.id, worker.id),
        (thread) => thread.run.kind === 'running',
      );

      const first = (await rig.history(session.id)).entries[0]?.id ?? '';

      const refusal = async (response: Response) => ({
        status: response.status,
        code: ApiError.parse(await response.json()).error.code,
      });

      const own = (await rig.history(session.id, worker.activeConversationId)).entries[0]?.id ?? '';

      assert.deepEqual(
        await refusal(await rig.rewindResponse(session.id, own, undefined, worker.activeConversationId)),
        { status: 409, code: 'conversation_not_rewindable' },
      );
      assert.deepEqual(await refusal(await rig.rewindResponse(session.id, first)), {
        status: 409,
        code: 'session_not_idle',
      });

      release();
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1,
      );
      await rig.settled(session.id);
      await waitFor(() => rig.thread(session.id, worker.id), runEnded);

      // Back to an empty conversation; the worker still answers the parent there.
      const moved = await rig.rewind(session.id, first);
      await rig.accepted(await rig.send(session.id, 'Ask w again', undefined, undefined, moved.conversationId));
      await waitFor(
        () => reports(rig, session.id),
        (found) => found.length === 1 && found[0]?.text.includes('second answer') === true,
      );
      await rig.settled(session.id);

      // The new conversation is the primary's, with its tools and without the workers' own.
      const after = seen.findLast((request) => request.orchestrator);
      assert.ok(after?.tools.includes('subagent'));
      assert.ok(!after?.tools.includes('message_agent'));

      // A cancel with its subagents still reaches the worker.
      await rig.accepted(await rig.send(session.id, 'Make w sleep', undefined, undefined, moved.conversationId));
      const sleeping = await command(rig, 'slept-again');
      await rig.settled(session.id);
      const { run } = await rig.thread(session.id);

      const cancelled = await rig.api(rig.conversation(session.id, moved.conversationId) + '/cancel', {
        operationId: crypto.randomUUID(),
        runId: runIdOf(run),
        includeSubagents: true,
      });

      assert.equal(cancelled.status, 202, await cancelled.clone().text());
      await cancelledCommand(sleeping);
      assert.equal((await rig.thread(session.id, worker.id)).run.kind, 'cancelled');
    } finally {
      release();
      await rig.close();
    }
  },
);
