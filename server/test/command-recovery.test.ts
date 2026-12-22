/**
 * Path: server/test/command-recovery.test.ts
 * Used by: bun run test.
 * Purpose: Shell receipts survive lost responses and a restart; a command that is lost or killed reaches an end state and frees the session. Outages, orphans and deleted sandboxes are in command-outage.test.ts.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse, type CommandIdentity } from '@cloud-swe/protocol';

import { commandSession, lifecycleRig } from './lifecycle-rig.ts';
import { toolResults } from './provider-request.ts';
import { type Call, waitFor } from './rig.ts';
import { commandIdentity, commandProgress, sandboxFile } from './sandbox-reader.ts';
import { DockerCommand } from './sandbox-tools.ts';

test(
  'shell receipts survive lost dispatch responses and a restart; timeout and cancellation stop remote work',
  { timeout: 60_000 },
  async () => {
    const rig = await lifecycleRig();
    let loseReceipt = false;
    const dispatches = () => rig.requests('POST', /\/commands$/).map(({ body }) => commandIdentity(body));

    rig.setIntercept(async (request, forward) => {
      if (!loseReceipt || !request.path.endsWith('/commands')) return undefined;
      loseReceipt = false;
      await forward();

      return new Response('receipt lost after execution began', { status: 503 });
    });

    const progress = (index: number) =>
      waitFor(async () => {
        const identity = dispatches()[index];

        return identity ? commandProgress(identity) : undefined;
      });

    try {
      const session = await rig.create();
      const path = `/v1/sessions/${session.id}/conversations/1`;
      const request = (suffix: string, body: Record<string, string>) => rig.api(path + suffix, body);
      const state = () => rig.session(session.id);
      const settled = () => rig.settled(session.id);
      const lastOutput = () => toolResults(rig.bodies.at(-1) ?? '').at(-1)?.output ?? '';

      const send = async (command: string, timeout?: number) => {
        const args: Call['arguments'] = { command };

        if (timeout !== undefined) args.timeout = timeout;
        const call = { id: crypto.randomUUID(), name: 'bash', arguments: args };

        return rig.accepted(await rig.send(session.id, 'Run the next command', undefined, call));
      };

      loseReceipt = true;
      await send('printf once >> launches.txt; sleep 0.3; cat launches.txt');
      assert.equal((await settled()).run.kind, 'completed');
      assert.equal(dispatches().length, 1, 'a missing dispatch receipt never redispatches the shell');
      assert.doesNotMatch(
        DockerCommand.parse(JSON.parse(rig.requests('POST', /\/commands$/)[0]?.body ?? '{}')).command,
        /"timeoutSeconds"/,
        'no default timeout',
      );
      assert.match(lastOutput(), /once/);

      await send('printf restart-once >> restart.txt; printf before-restart; sleep 2; cat restart.txt');
      assert.equal((await progress(1)).kind, 'running');
      await rig.restart();
      assert.equal((await settled()).run.kind, 'completed');
      assert.equal(dispatches().length, 2, 'restart reattaches to the UUID job, not another command POST');
      assert.match(rig.bodies.at(-1) ?? '', /before-restartrestart-once/);
      assert.doesNotMatch(rig.bodies.at(-1) ?? '', /restart-oncerestart-once/);

      await send('printf timeout-start; sleep 10; printf must-not-finish', 0.25);
      assert.equal((await settled()).run.kind, 'completed', 'the model receives a tool error and can answer');
      const timed = await progress(2);
      assert.equal(timed.kind, 'exited');

      if (timed.kind === 'exited') assert.equal(timed.termination, 'timeout');
      assert.doesNotMatch(timed.output, /must-not-finish/);
      assert.match(lastOutput(), /timed out/);

      const active = await send('printf cancel-start; sleep 10; printf must-not-survive');
      assert.equal((await progress(3)).kind, 'running');
      const cancelId = crypto.randomUUID();
      const cancellation = await request('/cancel', { operationId: cancelId, runId: active.runId });
      assert.equal(cancellation.status, 202, await cancellation.clone().text());
      const receipt = CancelRunResponse.parse(await cancellation.json());
      const stopped = await progress(3);
      assert.equal(stopped.kind, 'exited');

      if (stopped.kind === 'exited') assert.equal(stopped.termination, 'cancelled');
      assert.doesNotMatch(stopped.output, /must-not-survive/);
      assert.equal((await state()).run.kind, 'cancelled');
      assert.deepEqual(
        CancelRunResponse.parse(
          await (await request('/cancel', { operationId: cancelId, runId: active.runId })).json(),
        ),
        receipt,
      );
      assert.equal(dispatches().length, 4);
      await send('printf successor');
      assert.equal((await settled()).run.kind, 'completed');
      assert.deepEqual(
        CancelRunResponse.parse(
          await (await request('/cancel', { operationId: cancelId, runId: active.runId })).json(),
        ),
        receipt,
      );
      assert.equal(dispatches().length, 5, 'stale cancellation never targets successor work');
    } finally {
      await rig.close();
    }
  },
);

const FAST_LIMITS = { COMMAND_SILENCE_MS: '2500', COMMAND_STOP_MS: '1500' };

test(
  'a dispatch lost in transit ends as lost, frees the session, and cannot run if it arrives late',
  { timeout: 60_000 },
  async () => {
    let dropped: { path: string; body: string } | undefined;
    let attempts = 0;

    const session = await commandSession(({ path, body }) => {
      if (!path.endsWith('/commands')) return undefined;
      attempts++;

      if (attempts === 1) {
        dropped = { path, body };

        return new Response('connection lost before a receipt', { status: 503 });
      }

      return undefined;
    }, FAST_LIMITS);

    try {
      await session.send('printf ran > late.txt');
      assert.equal((await session.settled()).run.kind, 'completed');
      assert.equal(attempts, 1, 'a lost receipt never redispatches the shell');
      assert.equal(session.lastResult()?.isError, true);
      assert.match(session.lastResult()?.output ?? '', /stopped reporting/);

      assert.ok(dropped);
      const identity = commandIdentity(dropped.body);

      await fetch(new URL(dropped.path, process.env.DOCKER_SANDBOX_URL), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN, 'Content-Type': 'application/json' },
        body: dropped.body,
      });

      const late = await waitFor(
        () => commandProgress(identity),
        (current) => current?.kind === 'exited',
      );

      assert.equal(late?.kind === 'exited' ? late.termination : undefined, 'cancelled');
      assert.equal(await sandboxFile(identity.workspaceId, 'late.txt'), undefined, 'the late command never ran');

      await session.send();
      assert.equal((await session.settled()).run.kind, 'completed');
    } finally {
      await session.close();
    }
  },
);

test(
  'a killed supervisor ends as lost, whether watched or cancelled, and new work proceeds',
  { timeout: 60_000 },
  async () => {
    let identity: ReturnType<typeof CommandIdentity.parse> | undefined;

    // Far enough apart that a cancel which waited out the watch limit (about 5.5 s) is told from one that did not (about 1 s).
    const session = await commandSession(
      ({ path, body }) => {
        if (path.endsWith('/commands')) identity = commandIdentity(body);

        return undefined;
      },
      { COMMAND_SILENCE_MS: '6000', COMMAND_STOP_MS: '1000' },
    );

    try {
      await session.send('printf started; kill -9 $PPID; sleep 30');
      assert.equal((await session.settled()).run.kind, 'completed');
      assert.equal(session.lastResult()?.isError, true);
      assert.match(session.lastResult()?.output ?? '', /stopped reporting/);

      const first = identity;
      const active = await session.send('kill -9 $PPID; sleep 30');
      // The command has started, and so kills its reporter, before the cancel.
      const found = await waitFor(async () => (identity === first ? undefined : identity));
      await waitFor(() => commandProgress(found));
      const started = Date.now();
      const cancelled = await session.post('/cancel', { operationId: crypto.randomUUID(), runId: active.runId });
      assert.equal(cancelled.status, 202, await cancelled.clone().text());
      assert.ok(Date.now() - started < 3_000, 'cancellation does not wait out the watch limit');
      assert.equal((await session.settled()).run.kind, 'cancelled');

      await session.send('printf successor');
      assert.equal((await session.settled()).run.kind, 'completed');
      assert.match(session.lastResult()?.output ?? '', /successor/);
    } finally {
      await session.close();
    }
  },
);

test(
  'stopping the server leaves a running command as it is, and starts one afterwards that was not sent yet',
  { timeout: 60_000 },
  async () => {
    let unreachable = false;
    let github: PromiseWithResolvers<void> | undefined;
    let asked = false;

    const rig = await lifecycleRig();
    rig.setIntercept(async ({ host, path }) => {
      if (host === 'api.github.com' && github) {
        asked = true;
        await github.promise;
      }

      return unreachable && path.endsWith('/file') ? new Response(null, { status: 503 }) : undefined;
    });
    const dispatches = () => rig.requests('POST', /\/commands$/);

    try {
      const { id, workspace } = await rig.create();
      await rig.accepted(
        await rig.send(id, 'Run it', undefined, rig.bash('printf x >> runs.txt; sleep 2; cat runs.txt')),
      );
      const identity = commandIdentity((await waitFor(() => dispatches()[0])).body);
      await waitFor(() => commandProgress(identity));

      // Nothing tells the new server about the command yet, and still the chat is not stuck on it.
      await rig.restart(async () => {
        unreachable = true;
      });
      assert.equal((await rig.session(id)).run.kind, 'running');
      const steer = { operationId: crypto.randomUUID(), text: 'And then stop', mode: 'steer' };
      await rig.accepted(await rig.api(`${rig.conversation(id)}/messages`, steer));
      unreachable = false;
      assert.equal((await rig.settled(id)).run.kind, 'completed');
      assert.equal(await sandboxFile(workspace.id, 'runs.txt'), 'x');
      assert.equal(dispatches().length, 1);

      // A chat's first command waits for GitHub's answer before it is sent.
      github = Promise.withResolvers();
      asked = false;
      const other = await rig.create();
      await rig.accepted(await rig.send(other.id, 'Run it', undefined, rig.bash('printf y >> runs.txt; cat runs.txt')));
      await waitFor(() => asked, Boolean);
      setTimeout(() => github?.resolve(), 200);
      await rig.restart();
      assert.equal((await rig.settled(other.id)).run.kind, 'completed');
      assert.equal(await sandboxFile(other.workspace.id, 'runs.txt'), 'y');
      assert.equal(dispatches().length, 2);
    } finally {
      await rig.close();
    }
  },
);
