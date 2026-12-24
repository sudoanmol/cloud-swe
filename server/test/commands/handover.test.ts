// A command that takes long goes on after its call, and wakes the agent when it ends.

import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import type { Session } from '@cloud-swe/protocol';

import { MAX_HOPS } from '../../src/harness/threads.ts';
import { background, commands, FAST_COMMANDS, script } from '../support/background-rig.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer, providerError } from '../support/model-answer.ts';
import { askQuestion, type Call, call, messageFrom, model, waitFor } from '../support/rig.ts';
import { sandboxRun } from '../support/sandbox-reader.ts';

const SETTINGS = { ...FAST_COMMANDS, COMMAND_RECONCILE_MS: '300', DELIVERY_INTERVAL_MS: '300' };

/** Runs until the test lets it end by making the file `name`. */
const until = (name: string) => `echo begun ${name}; until [ -e ${name} ]; do sleep 0.1; done; echo ended ${name}`;
const slow = (name: string, wait = 1) => call('bash', { command: until(name), wait });
const letEnd = ({ workspace }: Session, ...names: string[]) => sandboxRun(workspace.id, `touch ${names.join(' ')}`);

/** How often the newest request to the model holds `text`. */
const told = (rig: Rig, text: string | RegExp) => (rig.bodies.at(-1) ?? '').split(text).length - 1;
const ENDED = /\[Your background command [0-9a-f-]{36}: exited/;
const RUNS_ON = /\[Your background command [0-9a-f-]{36}: running/;

/** Sends a message whose run makes the scripted calls, and waits until the chat only waits for a command. */
async function handOver(rig: Rig, session: Session, ...steps: Call[][]) {
  script(rig, ...steps);
  await rig.accepted(await rig.send(session.id, 'go'));

  return waitFor(
    () => rig.session(session.id),
    ({ run }) => run.kind === 'waiting',
  );
}

/** Long enough for a message that must not come. */
async function quiet(rig: Rig, id: string) {
  const { length } = rig.bodies;
  await setTimeout(1500);
  assert.equal(rig.bodies.length, length, 'the agent was asked nothing more');

  return rig.session(id);
}

test('a command that takes long goes on after its call, keeps the sandbox awake, and wakes the agent once when it ends', async () => {
  await using rig = await lifecycleRig({ ...SETTINGS, KEEPALIVE_INTERVAL_SECONDS: '1' });
  const session = await rig.create();
  const waiting = await handOver(rig, session, [slow('go')]);

  assert.deepEqual(waiting.run.kind === 'waiting' && waiting.run.for, 'command');
  const [command] = waiting.backgroundCommands;
  assert.equal(command?.state, 'running');
  assert.match(rig.lastOutput(), new RegExp(`begun go[^]*still running[^]*${command.id}[^]*woken when it ends`));
  assert.equal(rig.lastResult()?.isError, false);

  // Three times as long as a sandbox stays awake that nothing uses.
  await setTimeout(9_000);
  assert.equal(await rig.boxState(session.workspace.id), 'running');
  assert.equal(rig.bodies.length, 2);

  await letEnd(session, 'go');
  await waitFor(() => rig.bodies[2]);
  assert.equal(told(rig, ENDED), 1);
  assert.match(rig.bodies[2] ?? '', /exited[^\]]*after \d+ s\][^]*begun go[^]*ended go/);
  const { from, text } = messageFrom(await rig.history(session.id), 'command');
  assert.deepEqual([from.command.id, from.command.state], [command.id, 'exited']);
  assert.match(text ?? '', /^begun go\s+ended go\s*$/);
  assert.equal((await rig.settled(session.id)).run.kind, 'completed');
  assert.equal((await quiet(rig, session.id)).run.kind, 'completed');
  assert.equal(rig.dispatches().length, 1);
});

test('a restart at any point loses no command and no wake, and the call that runs again gives the same answer', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = session;
  let answer = Promise.withResolvers<void>();

  // While the call waits, after which it waits again.
  rig.setAnswer(async (body) => {
    if (rig.bodies.length === 1) return modelAnswer(model.id, [slow('go', 3)]);
    if (body.includes('still running')) await answer.promise;

    return modelAnswer(model.id);
  });
  await rig.accepted(await rig.send(id, 'go'));
  await waitFor(() => rig.dispatches()[0]);
  await rig.restart();
  await waitFor(() => rig.bodies[1]);
  const first = rig.lastOutput();
  assert.match(first, /still running/);

  // After the handover, before the result was saved: it looks as if the call never ended.
  await rig.restart(async () => {
    using db = new Database(join(rig.dataDir, 'state.db'));
    const { changes } = db.query("DELETE FROM entries WHERE session_id = ? AND kind = 'tool_result'").run(id);
    assert.equal(changes, 1);
  });
  await waitFor(() => rig.bodies[2]);
  assert.equal(rig.lastOutput(), first);
  assert.equal((await commands(rig, id)).length, 1);

  // While the chat only waits.
  answer.resolve();
  await waitFor(
    () => rig.session(id),
    ({ run }) => run.kind === 'waiting',
  );
  await rig.restart(async () => {
    await letEnd(session, 'go');
  });
  await waitFor(() => rig.bodies.find((body) => ENDED.test(body)));

  // While the agent reads that it ended.
  answer = Promise.withResolvers();
  await rig.restart();
  answer.resolve();
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  await quiet(rig, id);
  assert.equal(told(rig, ENDED), 1);
  assert.equal(rig.dispatches().length, 1);
});

test('a command that ends while its call hands it over is told of once', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  let isBlind = true;
  rig.setIntercept(({ method, path, search }) =>
    isBlind && method === 'GET' && path.endsWith('/file') && search.includes('.json')
      ? new Response(null, { status: 503 })
      : undefined,
  );
  await handOver(rig, session, [call('bash', { command: 'echo quick', wait: 2 })]);
  assert.equal(await quiet(rig, session.id).then(({ run }) => run.kind), 'waiting');
  isBlind = false;
  assert.equal((await rig.settled(session.id)).run.kind, 'completed');
  await quiet(rig, session.id);
  assert.equal(told(rig, ENDED), 1);
  assert.equal(rig.dispatches().length, 1);
});

test('a message sent into the run ends a wait, unless the command ends soon after, and one that queues does not', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = session;
  const read = (steps: number) => waitFor(() => rig.bodies[steps]);

  const say = async (text: string, mode: 'steer' | 'followUp') => rig.accepted(await rig.submit(id, { text, mode }));

  let command = '';
  rig.setAnswer(async () => {
    [{ id: command = '' } = {}] = await commands(rig, id);
    const step = [slow('soon', 600), slow('go', 600), call('bash_output', { id: command, wait: 240 })];

    return modelAnswer(
      model.id,
      [step[rig.bodies.length - 1]].filter((one) => one !== undefined),
    );
  });

  await rig.accepted(await rig.send(id, 'go'));
  await waitFor(() => rig.dispatches()[0]);
  await say('Quick question', 'steer');
  await letEnd(session, 'soon');
  assert.match(await read(1), /Quick question/);
  assert.match(rig.lastOutput(), /ended soon/);
  assert.doesNotMatch(rig.lastOutput(), /still running/);

  await waitFor(() => rig.dispatches()[1]);
  await say('For later', 'followUp');
  await setTimeout(5_000);
  assert.equal(rig.bodies.length, 2);
  await say('How is it going?', 'steer');
  assert.match(await read(2), /How is it going\?/);
  assert.match(rig.lastOutput(), /begun go[^]*still running/);

  await setTimeout(1_000);
  await say('And now?', 'steer');
  assert.match(await read(3), /And now\?/);
  assert.match(rig.lastOutput(), /running\. Output bytes/);
  await read(4);
  assert.equal(told(rig, 'For later'), 1);

  await letEnd(session, 'go');
  await read(5);
  assert.equal(told(rig, ENDED), 1);
});

test('a call that reads the end of a command is the only one to tell of it', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = session;

  rig.setAnswer(async () => {
    if (rig.bodies.length === 1) return modelAnswer(model.id, [slow('go')]);
    if (rig.bodies.length > 2) return modelAnswer(model.id);
    const [command] = await commands(rig, id);

    return modelAnswer(model.id, [call('bash_output', { id: command?.id ?? '', wait: 60 })]);
  });
  await rig.accepted(await rig.send(id, 'go'));
  await waitFor(() => rig.bodies[1]);
  await setTimeout(1_000);
  await letEnd(session, 'go');
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.lastOutput(), /exited[^]*ended go/);
  await quiet(rig, id);
  assert.equal(told(rig, ENDED), 0);
});

test('two commands that end at once are both told of', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const wakes = call('bash_background', { command: until('two'), wake: true });
  await handOver(rig, session, [slow('one'), wakes]);
  await letEnd(session, 'one', 'two');
  await waitFor(() => told(rig, ENDED) === 2, Boolean);
  await rig.settled(session.id);
  await quiet(rig, session.id);
  assert.equal(told(rig, ENDED), 2);
});

test('a command that hangs wakes the agent again and again, until it stops it', async () => {
  await using rig = await lifecycleRig({ ...SETTINGS, COMMAND_REMIND_MS: '2000' });
  const session = await rig.create();
  const { id } = await handOver(rig, session, [slow('never')]);
  await waitFor(() => told(rig, RUNS_ON) === 2, Boolean);

  const [command] = await commands(rig, id);
  script(rig, [call('bash_stop', { id: command?.id ?? '' })]);
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  await setTimeout(2_000);
  await quiet(rig, id);
  assert.equal(told(rig, ENDED), 0);
  assert.equal((await commands(rig, id))[0]?.state, 'exited');
});

test("the person's stop, also while the chat only waits, ends what a call handed over, but not a dev server", async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { run } = await handOver(rig, session, [background(until('server')), slow('go')]);
  assert.ok(run.kind === 'waiting');
  await rig.cancelled(await rig.cancel(session.id, run.runId));

  const states = await waitFor(
    () => commands(rig, session.id),
    (all) => all.some(({ state }) => state === 'exited'),
  );

  assert.deepEqual(states.map((command) => [command.command.includes('server'), command.state]).toSorted(), [
    [false, 'exited'],
    [true, 'running'],
  ]);
  // The run itself had ended well.
  assert.equal((await quiet(rig, session.id)).run.kind, 'completed');

  // The one that goes on was not to wake it.
  await letEnd(session, 'server');
  await quiet(rig, session.id);
  assert.equal((await rig.run(session.id, 'Hello again')).run.kind, 'completed');
});

test('a chat that was taken back to before a command is not woken for it', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  await handOver(rig, session, [slow('go')]);
  const [first] = (await rig.history(session.id)).entries;
  await rig.rewind(session.id, first?.id ?? '');
  assert.notEqual((await rig.session(session.id)).run.kind, 'waiting');
  await letEnd(session, 'go');
  await quiet(rig, session.id);
});

test('a chat is told that its sandbox was deleted with the command it waited for', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  await handOver(rig, session, [slow('go')]);
  await rig.sandbox(session.workspace.id, '', undefined, 'DELETE');
  await waitFor(() => told(rig, /\[Your background command [0-9a-f-]{36}: lost/) === 1, Boolean);
  await rig.settled(session.id);
  assert.equal((await commands(rig, session.id))[0]?.state, 'lost');
});

test('a job that only a background command asked for looks at it, and wakes the agent', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  await handOver(rig, session, [call('bash_background', { command: until('go'), wake: true })]);
  await letEnd(session, 'go');
  await waitFor(() => told(rig, ENDED) === 1, Boolean);
  assert.equal((await rig.settled(session.id)).run.kind, 'completed');
});

test('an answer to a question ends a wait, as a message does', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  script(rig, [askQuestion()], [slow('go', 600)]);
  await rig.accepted(await rig.send(session.id, 'go'));
  await waitFor(() => rig.dispatches()[0]);
  const [question] = (await rig.session(session.id)).questions;
  const answered = await rig.api(`/v1/sessions/${session.id}/questions/${question?.id ?? ''}`, {
    answers: [{ questionIndex: 0, optionIndexes: [0] }],
  });
  assert.equal(answered.status, 200, await answered.clone().text());
  assert.match(await waitFor(() => rig.bodies[2]), /still running[^]*Redis/);
});

test('a chat whose run failed can be stopped while it still waits for a command', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = session;
  rig.setAnswer(() =>
    rig.bodies.length === 1 ? modelAnswer(model.id, [slow('go')]) : providerError(400, 'invalid_request_error', 'No'),
  );
  await rig.accepted(await rig.send(id, 'go'));
  const { run } = await rig.settled(id);
  assert.ok(run.kind === 'failed');
  assert.equal(run.for, 'command');

  await rig.cancelled(await rig.cancel(id, run.runId));
  await waitFor(
    () => commands(rig, id),
    ([command]) => command?.state === 'exited',
  );
  const { run: stopped } = await quiet(rig, id);
  assert.deepEqual([stopped.kind, stopped.kind === 'failed' && stopped.for], ['failed', undefined]);
  // Nothing is left to stop.
  assert.equal((await rig.cancel(id, run.runId)).status, 409);
});

test('a stop that a restart cut off is carried out after it', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = await handOver(rig, session, [slow('go')]);
  await rig.restart(async () => {
    using db = new Database(join(rig.dataDir, 'state.db'));
    // What the write of the stop leaves.
    const { changes } = db
      .query(
        `UPDATE background_commands SET record = json_set(record, '$.wakeAt', NULL, '$.record.stoppedBy', 'user')
         WHERE session_id = ?`,
      )
      .run(id);
    assert.equal(changes, 1);
  });
  await waitFor(
    () => commands(rig, id),
    ([command]) => command?.state === 'exited',
  );
});

test('a subagent that the person stops while it only waits for a command reports to its parent', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const { id } = await rig.create();
  const isSubagents = (body: string) => !body.includes('"name":"delegate_task"');
  const isFirst = (body: string) => !body.includes('"tool_result"');
  const task = () => call('delegate_task', { title: 'Build it', task: 'Run the build' });

  rig.setAnswer((body) => modelAnswer(model.id, isFirst(body) ? [isSubagents(body) ? slow('go') : task()] : []));
  await rig.accepted(await rig.send(id, 'go'));

  const child = await waitFor(async () =>
    (await rig.list()).sessions.find((one) => one.id !== id && one.run.kind === 'waiting'),
  );
  assert.ok(child.run.kind === 'waiting');
  await rig.cancelled(await rig.cancel(child.id, child.run.runId));
  await waitFor(() => rig.bodies.find((body) => /Report of your subagent[^]*stopped by the user/.test(body)));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
});

test("a subagent's report waits for the command it is to be woken for", async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const { id } = await rig.create();
  const isSubagents = (body: string) => !body.includes('"name":"delegate_task"');
  const asked = (who: 'parent' | 'child') => rig.bodies.filter((body) => isSubagents(body) === (who === 'child'));

  rig.setAnswer((body) => {
    if (!isSubagents(body)) {
      const task = call('delegate_task', { title: 'Build it', task: 'Run the build' });

      return modelAnswer(model.id, asked('parent').length === 1 ? [task] : []);
    }

    const count = asked('child').length;

    return modelAnswer(model.id, count === 1 ? [slow('go')] : [], { text: `Child's answer ${count}` });
  });
  await rig.accepted(await rig.send(id, 'go'));

  const child = await waitFor(async () => {
    const { sessions } = await rig.list();

    return sessions.find((one) => one.id !== id && one.run.kind === 'waiting')?.id;
  });

  await quiet(rig, id);
  assert.equal(asked('parent').length, 2);
  await letEnd(await rig.session(child), 'go');
  const report = await waitFor(() => asked('parent')[2]);
  assert.match(report, /Report of your subagent[^]*Child's answer 3/);
  assert.doesNotMatch(report, /Child's answer 2/);
});

test('at the last step without a person no wake is promised, and the sandbox may sleep', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = session;

  rig.setAnswer(() => {
    if (rig.bodies.length > 1) return modelAnswer(model.id);
    rig.store(id).db.sql.query('UPDATE inputs SET hop_count = ? WHERE session_id = ?').run(MAX_HOPS, id);

    return modelAnswer(model.id, [slow('go')]);
  });
  await rig.accepted(await rig.send(id, 'go'));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.match(rig.lastOutput(), /still running[^]*You are not woken/);
  await letEnd(session, 'go');
  await quiet(rig, id);
});

test('a chat that is archived is not woken, and its command stops', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  await handOver(rig, session, [slow('go')]);
  await rig.archive(session.id);
  assert.notEqual((await rig.session(session.id)).run.kind, 'waiting');
  await letEnd(session, 'go').catch(() => undefined);
  assert.notEqual((await quiet(rig, session.id)).archivedAt, null);
});

test('a chat that is archived while it works ends its run, and stays archived with what that left behind', async () => {
  await using rig = await lifecycleRig(SETTINGS);
  const session = await rig.create();
  const { id } = session;
  script(rig, [slow('go', 3)], [slow('news')], [slow('last', 3)]);
  await rig.accepted(await rig.send(id, 'go'));
  await waitFor(() => rig.dispatches()[0]);
  await rig.archive(id);

  // News that joins the run is no reason to take it out of the archive.
  await waitFor(() => rig.dispatches()[2]);
  await letEnd(session, 'go');
  await waitFor(() => told(rig, ENDED) === 1, Boolean);
  assert.equal((await rig.settled(id)).run.kind, 'completed');

  await waitFor(
    () => commands(rig, id),
    (all) => all.length === 3 && all.every(({ state }) => state === 'exited'),
  );
  assert.notEqual((await quiet(rig, id)).archivedAt, null);
  assert.equal((await rig.run(id, 'Hello again')).archivedAt, null);
});
