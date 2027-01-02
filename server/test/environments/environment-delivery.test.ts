import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import { SessionId } from '@cloud-swe/protocol';
import { ListEnvironmentsResponse } from '@cloud-swe/protocol/environments';

import { putEnvironment, setVariable } from '../../src/environments/environments.ts';
import { memoryDb } from '../support/fakes.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { type Call, model, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';

test('an agent edit replayed after a newer client edit changes nothing', () => {
  const db = memoryDb();

  const session = { kind: 'session', sessionId: SessionId.parse(crypto.randomUUID()) } as const;
  putEnvironment(db, 'dev');
  setVariable(db, 'dev', 'FOO', 'agent', session, 'call-1');
  setVariable(db, 'dev', 'FOO', 'client', { kind: 'client' });
  const replay = setVariable(db, 'dev', 'FOO', 'agent', session, 'call-1');
  assert.ok(replay.ok);
  assert.equal(replay.value.variables.FOO?.value, 'client');
  assert.deepEqual(replay.value.variables.FOO?.updatedBy, { kind: 'client' });
});

test('environment variables reach agent commands', async (t) => {
  await using rig = await lifecycleRig({ COMMAND_SILENCE_MS: '2500' });
  const bash = (id: string, command: string) => ({ id, name: 'bash', arguments: { command } });

  const calls: Call[][] = [
    [bash('a', 'echo "A=$FOO"')],
    [],
    [bash('b', 'echo started > started.txt; until [ -f release ]; do sleep 0.1; done; echo "B=$FOO"')],
    [],
    [bash('c', 'echo "C=$FOO"')],
    [],
    [{ id: 'set', name: 'set_environment_variable', arguments: { name: 'BAR', value: 'agent' } }],
    [bash('d', 'echo "BAR=$BAR FOO=$FOO"')],
    [],
    [bash('e', 'echo "E=$FOO"')],
    [],
    [bash('f', 'sleep 1; echo "SLOW=$FOO"')],
    [],
  ];

  let delaySync = false;
  rig.setAnswer(() => modelAnswer(model.id, calls.shift() ?? []));
  rig.setIntercept(async ({ path }) => {
    if (delaySync && path.endsWith('/exec')) {
      delaySync = false;
      // oxlint-disable-next-line tests/no-real-time-wait -- simulates a slow sync longer than the 2.5 s silence limit.
      await setTimeout(3_200);
    }

    return undefined;
  });

  const { bodies } = rig;
  const api = (path: string, method?: string, body?: Record<string, string>) => rig.api(path, body, method);
  const route = (path: string) => path.split('/').at(-1) ?? '';

  const envWrites = () =>
    rig.log.filter((call) => route(call.path) === 'file' && call.body.includes('.cloud-swe/env.json'));

  await api('/v1/environments/dev', 'PUT', {});
  await api('/v1/environments/dev/variables/FOO', 'PUT', { value: 'one' });

  const session = await rig.create('dev');

  const send = async (text: string) => {
    const { runId } = await rig.accepted(await rig.send(session.id, text));

    const current = await waitFor(
      () => rig.session(session.id),
      ({ run }) => run.kind !== 'idle' && run.runId === runId && run.kind !== 'running',
    );

    assert.equal(current.run.kind, 'completed', JSON.stringify(current.run));
  };

  await send('first');
  assert.match(rig.lastOutput(), /A=one/);
  assert.equal(envWrites().length, 1);
  assert.match(bodies[0] ?? '', /This session uses the environment `dev`/);
  assert.match(bodies[0] ?? '', /Normal variables: `FOO`/);

  // An edit reaches the next command, but not one that is already running, even across a restart.
  await api('/v1/environments/dev/variables/FOO', 'PUT', { value: 'two' });
  await rig.accepted(await rig.send(session.id, 'second'));
  await waitFor(() => sandboxFile(session.workspace.id, 'started.txt'));

  await api('/v1/environments/dev/variables/FOO', 'PUT', { value: 'three' });
  assert.equal(envWrites().length, 2);
  await rig.restart();

  // The restarted server resumes the run by itself and reattaches to command b; then release b.
  await sandboxRun(session.workspace.id, 'touch release');
  await waitFor(
    () => api(`/v1/sessions/${session.id}`),
    () => /B=/.test(rig.lastOutput()),
  );

  assert.match(rig.lastOutput(), /B=two/);
  assert.equal(rig.dispatches().length, 2, 'the command from before the restart is not sent again');

  await send('third');
  assert.match(rig.lastOutput(), /C=three/);
  assert.equal(envWrites().length, 3);

  await send('fourth');
  assert.match(rig.lastOutput(), /BAR=agent FOO=three/);
  const { environments } = ListEnvironmentsResponse.parse(await (await api('/v1/environments')).json());
  assert.deepEqual(environments[0]?.variables.BAR?.updatedBy, { kind: 'session', sessionId: session.id });
  assert.match(bodies.at(-1) ?? '', /The environment changed\. It is now:[^]*Normal variables: `FOO`, `BAR`\./);
  // Told at the end of the conversation, so the model's cache of what came before still counts.
  const start = (body = '') => /"system":.*?\]/.exec(body)?.[0];
  assert.ok(start(bodies[0]));
  assert.equal(start(bodies.at(-1)), start(bodies[0]));

  // Nothing changed: the command dispatches with no file write or setup command.
  const before = rig.log.length;
  await send('fifth');
  assert.match(rig.lastOutput(), /E=three/);
  assert.equal(envWrites().length, 4);
  assert.deepEqual(
    rig.log.slice(before).filter((call) => route(call.path) === 'exec'),
    [],
    'an unchanged environment makes no setup call',
  );

  await t.test('a slow sync does not count against the fresh command', async () => {
    await api('/v1/environments/dev/variables/FOO', 'PUT', { value: 'slow' });
    delaySync = true;
    await send('sixth');
    assert.equal(delaySync, false, 'the sync took the slow path');
    const result = rig.lastResult();

    assert.notEqual(result?.isError, true, result?.output);
    assert.match(result?.output ?? '', /SLOW=slow/);
  });
});

test('headers that fail while the env file is written fail that update only, and the next one applies both', async () => {
  await using rig = await lifecycleRig();
  await rig.api('/v1/environments/dev', {}, 'PUT');
  await rig.api('/v1/environments/dev/variables/FOO', { value: 'one' }, 'PUT');
  const { id, workspace } = await rig.create('dev');
  // The environment changed since the last sync.
  const old = '0'.repeat(64);
  rig.store(id).saveSandboxSync(JSON.stringify({ workspaceId: workspace.id, envFile: old, secrets: old }));

  const failed = Promise.withResolvers<void>();

  rig.setIntercept(async ({ path }) => {
    if (path.endsWith('/headers')) {
      failed.resolve();

      return new Response('down', { status: 503 });
    }

    if (path.endsWith('/exec')) {
      await failed.promise;
      // The server hears of it before the write goes on.
      await setImmediate();
    }

    return undefined;
  });

  const read = () => rig.api(`/v1/sessions/${id}/files/search?query=note`);
  const headers = () => rig.requests('POST', /\/headers$/).length;
  const before = headers();
  assert.equal((await read()).status, 200, 'a failed update never fails the read');
  assert.equal(headers(), before + 1);

  rig.setIntercept(() => undefined);
  assert.equal((await read()).status, 200);
  assert.equal(headers(), before + 2);
  assert.match(await sandboxFile(workspace.id, '.cloud-swe/env.json').then(String), /"FOO":"one"/);
});
