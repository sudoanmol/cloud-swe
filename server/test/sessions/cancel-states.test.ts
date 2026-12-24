import assert from 'node:assert/strict';
import test from 'node:test';

import { CancelRunResponse } from '@cloud-swe/protocol';

import { hold, type Intercept, lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer, streamedAnswer } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, model, refusal, waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress } from '../support/sandbox-reader.ts';

const FAST = { COMMAND_STOP_MS: '1500', COMMAND_SILENCE_MS: '2500', COMMAND_RECONCILE_MS: '500' };

/** A session whose run is in a `bash` call, with the requests a client makes to cancel it. */
async function running(command: string, intercept: Intercept) {
  const rig = await lifecycleRig(FAST);
  const { id, workspace } = await rig.create();
  // An older environment, so the command first updates it.
  const old = '0'.repeat(64);
  rig.store(id).saveSandboxSync(JSON.stringify({ workspaceId: workspace.id, envFile: old, secrets: old }));
  rig.setIntercept(intercept);
  const { runId } = await rig.accepted(await rig.send(id, 'Run it', undefined, rig.bash(command)));
  const operationId = crypto.randomUUID();

  return {
    rig,
    id,
    runId,
    cancel: () => rig.cancel(id, runId, operationId),
    receipt: () => rig.api(`/v1/sessions/${id}/operations/${operationId}`),
  };
}

test('a cancelled run shows as cancelling until it has ended, needs no model key, and holds back new messages meanwhile', async () => {
  // The command waits for the sandbox to take its environment, which a cancel does not cut short.
  const writing = hold('request', ({ path, body }) => path.endsWith('/file') && body.includes('env.json'));
  const { rig, id, runId, cancel } = await running('true', writing.intercept);
  await using _ = rig;

  try {
    await writing.held();
    // The keep-alive brings the environment too, and may have been first: before the call, a cancel has nothing to wait for.
    await waitFor(
      () => rig.snapshot(id),
      ({ live }) => live.tools.length > 0,
    );
    assert.equal((await rig.api('/v1/credentials/models/anthropic', {}, 'DELETE')).status, 200);
    const cancelled = cancel();
    const during = await waitFor(
      () => rig.session(id),
      ({ run }) => run.kind !== 'running',
    );
    assert.deepEqual(during.run, { kind: 'cancelling', runId });

    const key = { key: 'another-key' };
    assert.equal((await rig.api('/v1/credentials/models/anthropic', key, 'PUT')).status, 200);
    const early = await rig.send(id, 'Too early');
    assert.deepEqual(await refusal(early), { status: 409, code: 'session_settling' });

    writing.release();
    assert.equal((await cancelled).status, 202);
    assert.deepEqual((await rig.settled(id)).run, { kind: 'cancelled', runId });
    assert.equal(rig.dispatches().length, 0, 'the command never started');
  } finally {
    writing.release();
  }
});

test('until a command is known to have stopped, its cancel stays unconfirmed and new messages are held back', async () => {
  let unreachable = true;

  const { rig, id, cancel, receipt } = await running('printf started; sleep 30', ({ path, body }) =>
    unreachable && path.endsWith('/file') && body.includes('.cancel') ? new Response('no', { status: 503 }) : undefined,
  );

  await using _ = rig;
  const dispatched = await waitFor(() => rig.dispatches()[0]);
  const progress = () => commandProgress(commandIdentity(dispatched.body));
  await waitFor(progress);

  for (const ask of [cancel, receipt]) {
    const response = await ask();
    assert.deepEqual(await refusal(response), { status: 503, code: 'cancel_unconfirmed' });
  }

  assert.equal((await rig.session(id)).run.kind, 'uncertain');
  const early = await rig.send(id, 'Too early');
  assert.deepEqual(await refusal(early), { status: 409, code: 'session_settling' });

  unreachable = false;
  assert.equal((await cancel()).status, 202, 'the same cancel is sent again');
  assert.equal(CancelRunResponse.parse(await (await receipt()).json()).action, 'cancel_run');
  const ended = await progress();
  assert.equal(ended?.kind === 'exited' && ended.termination, 'cancelled');
  await rig.run(id, 'Now it is taken');
});

test('while a command nobody can account for may still run, nothing new starts or writes in the sandbox beside it', async () => {
  await using rig = await lifecycleRig(FAST);
  let unreachable = true;

  // Once the command runs, the sandbox's files can't be reached.
  rig.setIntercept(({ path }) =>
    unreachable && rig.dispatches().length > 0 && path.endsWith('/file')
      ? new Response('no', { status: 503 })
      : undefined,
  );

  const calls: Call[] = [
    { id: 'write', name: 'write', arguments: { path: 'a.txt', content: 'x' } },
    { id: 'edit', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'x', newText: 'y' }] } },
    { id: 'bash', name: 'bash', arguments: { command: 'true' } },
    { id: 'bash_background', name: 'bash_background', arguments: { command: 'true' } },
    { id: 'git_clone', name: 'git_clone', arguments: { url: 'https://github.com/owner/repo' } },
  ];

  // A command with a time limit is given up on some seconds after it.
  const steps = [[{ id: 'lost', name: 'bash', arguments: { command: 'sleep 30', timeout: 1 } }], calls];
  rig.setAnswer(() => modelAnswer(model.id, steps.shift()));

  const { id } = await rig.create();
  await rig.accepted(await rig.send(id, 'Go'));
  const body = await waitFor(() => rig.bodies[2]);
  const refused = toolResults(body).filter(({ callId }) => callId !== 'lost');
  assert.equal(refused.length, calls.length);

  for (const { callId, isError, output } of refused) {
    assert.equal(isError, true, callId);
    assert.match(output, /Remote command outcome is unresolved; no automatic re-execution/, callId);
  }

  assert.deepEqual((await rig.session(id)).repos, [], 'the refused clone registered nothing');

  // The app shows it as a command whose outcome nobody knows.
  const { tools } = (await rig.snapshot(id)).live;
  assert.deepEqual(
    tools.map(({ name, outcome }) => [name, outcome.kind]),
    [['bash', 'uncertain']],
  );

  unreachable = false;
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.deepEqual((await rig.snapshot(id)).live.tools, []);
});

test('the part of an answer written before a cancel is kept, marked interrupted', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();
  rig.setAnswer(() => streamedAnswer(model.id, ['HALF-AN-ANSWER', ...Array<string>(100).fill('.')], 100));

  const { id } = await rig.create();
  const { runId } = await rig.accepted(await rig.send(id, 'Write'));
  await waitFor(
    async () => (await rig.snapshot(id)).live.message,
    (message) => JSON.stringify(message).includes('HALF-AN-ANSWER'),
  );
  await rig.cancelled(await rig.cancel(id, runId));

  const kept = (await rig.history(id)).entries.at(-1);
  assert.ok(kept?.kind === 'message' && kept.role === 'assistant');
  assert.equal(kept.status, 'interrupted');
  assert.match(JSON.stringify(kept.content), /HALF-AN-ANSWER/);
});
