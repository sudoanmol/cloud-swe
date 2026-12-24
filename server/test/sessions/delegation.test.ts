import assert from 'node:assert/strict';
import test from 'node:test';

import { thread } from '../../src/harness/threads.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer, providerError } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { call, model, runEnded, userMessage, waitFor } from '../support/rig.ts';
import type { Settings } from '../support/server.ts';

const REPORT = 'Report of your subagent';
const isSubagents = (body: string) => !body.includes('"name":"delegate_task"');

/**
 * A chat whose agent gives a task to a subagent when it is told to, and answers with a count of what it was asked. The
 * subagent's answers are held until `gate` lets them go.
 */
async function delegating({ wait = false, settings = {} }: { wait?: boolean; settings?: Settings } = {}) {
  const rig = await lifecycleRig(settings);
  const asked = { parent: [] as string[], child: [] as string[] };
  const gate = Promise.withResolvers<void>();

  rig.setAnswer(async (body) => {
    if (isSubagents(body)) {
      asked.child.push(body);
      await gate.promise;

      return modelAnswer(model.id, [], { text: 'The answer is 42' });
    }

    asked.parent.push(body);
    const isFirst = asked.parent.length === 1;
    const task = call('delegate_task', { title: 'Find the answer', task: 'What is the answer?', wait });

    return modelAnswer(model.id, isFirst ? [task] : [], { text: `Answer ${asked.parent.length}` });
  });

  const { id } = await rig.create();
  await rig.accepted(await rig.submit(id, { text: 'Ask a subagent' }));
  await waitFor(() => asked.child[0]);
  const { sessions } = await rig.list();
  const child = sessions.find((one) => one.id !== id)?.id;
  assert.ok(child);

  return {
    ...rig,
    id,
    child,
    asked,
    letGo: () => gate.resolve(),
    owes: () => thread(rig.services().db, child)?.owesReport,
    /** What is still on its way, and what isn't. */
    deliveries: () =>
      rig
        .services()
        .db.sql.query<{ kind: string; status: string }, []>('SELECT kind, status FROM thread_deliveries ORDER BY id')
        .all()
        .map(({ kind, status }) => `${kind} ${status}`),
    reports: async () =>
      (await rig.history(id)).entries.filter((entry) => JSON.stringify(entry).includes(REPORT)).length,
  };
}

/** Long enough for a message that must not come. */
const quiet = async (rig: Rig, id: string) => {
  const { length } = rig.bodies;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(rig.bodies.length, length, 'nobody was asked anything more');

  return rig.session(id);
};

test("a subagent works beside its parent, and its report starts the parent's next run", async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;

  // The parent has ended its turn while the subagent is still at work.
  await rig.settled(id);
  assert.equal(rig.owes(), true);
  assert.match(toolResults(asked.parent[1] ?? '')[0]?.output ?? '', new RegExp(`Subagent ${child}.*working on it`));

  rig.letGo();
  const report = await waitFor(() => asked.parent[2]);
  assert.match(report, new RegExp(`${REPORT} ${child}.*Find the answer.*State: done.*The answer is 42`));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal((await quiet(rig, id)).run.kind, 'completed');
  assert.deepEqual([asked.parent.length, asked.child.length, await rig.reports()], [3, 1, 1]);
  assert.deepEqual(rig.deliveries(), ['task delivered', 'report delivered']);
  assert.equal(rig.owes(), false);

  // The subagent is a session like any other, which knows whom it works for and can ask only it.
  const made = await rig.session(child);
  assert.equal(made.title, 'Find the answer');
  assert.notEqual(made.workspace.id, (await rig.session(id)).workspace.id);
  userMessage((await rig.history(child)).entries, `[Task from session ${id}`);
  assert.doesNotMatch(asked.child[0] ?? '', /"name":"(ask_user_question|request_network_secret)"/);
  assert.match(asked.child[0] ?? '', /"name":"thread_send"/);

  // Another message of the person's to the subagent is between the two of them.
  await rig.run(child, 'Are you sure?');
  await quiet(rig, id);
  assert.equal(await rig.reports(), 1);
});

test('a call that waits returns the report, which then comes to the parent only there, also after a restart', async () => {
  await using rig = await delegating({ wait: true });
  const { id, child, asked } = rig;
  await rig.restart();
  // Both go on: the subagent with its task, and the call with waiting for the same subagent.
  await waitFor(() => asked.child[1]);
  rig.letGo();

  const [result] = toolResults(await waitFor(() => asked.parent[1]));
  assert.match(result?.output ?? '', new RegExp(`Report of subagent ${child}[^]*State: done[^]*The answer is 42`));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  await rig.restart();
  await quiet(rig, id);
  assert.deepEqual([asked.parent.length, await rig.reports(), (await rig.list()).sessions.length], [2, 0, 2]);
  assert.deepEqual(rig.deliveries(), ['task delivered', 'report delivered']);
});

test('stopping a chat stops its subagents, and nothing of theirs starts it again', async () => {
  await using rig = await delegating({ wait: true });
  const { id, child, asked } = rig;
  const { run } = await rig.session(id);
  assert.ok('runId' in run);
  await rig.cancelled(await rig.cancel(id, run.runId));

  for (const one of [id, child]) assert.equal((await rig.settled(one)).run.kind, 'cancelled');
  rig.letGo();
  assert.equal((await quiet(rig, id)).run.kind, 'cancelled');
  assert.deepEqual([asked.parent.length, asked.child.length, rig.owes()], [1, 1, false]);
  assert.deepEqual(rig.deliveries(), ['task delivered']);
});

test('a parent hears of a subagent that the person stopped, and of one that failed', async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;
  await rig.settled(id);
  const { run } = await rig.session(child);
  assert.ok('runId' in run);
  await rig.cancelled(await rig.cancel(child, run.runId));
  assert.match(await waitFor(() => asked.parent[2]), /State: stopped by the user/);
  await rig.settled(id);

  const calls = [call('thread_send', { session: child, message: 'Try again' })];
  rig.setAnswer((body) => {
    if (isSubagents(body)) return providerError(400, 'invalid_request_error', 'No');
    asked.parent.push(body);

    return modelAnswer(model.id, calls.splice(0));
  });
  await rig.accepted(await rig.submit(id, { text: 'Have it try again' }));
  await waitFor(() => asked.parent.find((body) => body.includes('State: failed')));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  userMessage((await rig.history(child)).entries, `[From session ${id}`);
});

test('a rewind stops the subagents made in the part it cuts', async () => {
  await using rig = await delegating();
  const { id, child } = rig;
  await rig.settled(id);
  await rig.rewind(id, userMessage((await rig.history(id)).entries, 'Ask a subagent').id);
  assert.equal((await waitFor(() => rig.session(child), runEnded)).run.kind, 'cancelled');
  rig.letGo();
  await quiet(rig, id);
  assert.deepEqual([rig.asked.parent.length, rig.owes()], [2, false]);
});
