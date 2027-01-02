import assert from 'node:assert/strict';
import test from 'node:test';

import { type CreateSessionRequest, OperationId } from '@cloud-swe/protocol';

import { fromAgent, taskFrom } from '../../src/harness/said.ts';
import { closeTask, send, thread } from '../../src/harness/threads.ts';
import { sessionCreation } from '../../src/sandboxes/store.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer, providerError } from '../support/model-answer.ts';
import { PAYERS } from '../support/prompt-cache.ts';
import { isSubagents, toolResults } from '../support/provider-request.ts';
import { answering } from '../support/providers.ts';
import { call, model, messageFrom, runEnded, userMessage, waitFor } from '../support/rig.ts';
import type { Settings } from '../support/server.ts';

const REPORT = 'Report of your subagent';

/**
 * A chat whose agent gives a task to a subagent when it is told to, and answers with a count of what it was asked. The
 * subagent's answers are held until `gate` lets them go.
 */
async function delegating({
  wait = false,
  settings = {},
  repo,
}: { wait?: boolean; settings?: Settings; repo?: CreateSessionRequest['repo'] } = {}) {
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
    const task = call('delegate_task', {
      title: 'Find the answer',
      task: 'What is the answer?',
      isolation: 'shared',
      wait,
    });

    return modelAnswer(model.id, isFirst ? [task] : [], { text: `Answer ${asked.parent.length}` });
  });

  const { id } = await rig.create(undefined, repo);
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
    /** The chat's run once it has ended and its subagent is still at work. */
    waiting: async () => {
      const { run } = await waitFor(
        () => rig.session(id),
        (session) => session.run.kind === 'waiting',
      );
      assert.ok(run.kind === 'waiting');

      return run;
    },
    /** What is still on its way, and what isn't. */
    deliveries: () =>
      rig
        .services()
        .db.sql.query<{ kind: string; status: string }, []>('SELECT kind, status FROM thread_deliveries ORDER BY id')
        .all()
        .map(({ kind, status }) => `${kind} ${status}`),
    reports: async () =>
      (await rig.history(id)).entries.filter((entry) => entry.kind === 'message' && entry.from?.kind === 'report')
        .length,
  };
}

/** Long enough for a message that must not come. */
const quiet = async (rig: Rig, id: string) => {
  const { length } = rig.bodies;
  // oxlint-disable-next-line tests/no-real-time-wait -- quiet period confirming no unsolicited follow-up run starts
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(rig.bodies.length, length, 'nobody was asked anything more');

  return rig.session(id);
};

test("a subagent works beside its parent, and its report starts the parent's next run", async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;

  // The parent has ended its turn while the subagent is still at work.
  await rig.waiting();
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
  // Each message says who it is from as data, and its text has only their words.
  const { title } = await rig.session(id);
  assert.deepEqual(messageFrom(await rig.history(child), 'task'), {
    from: { kind: 'task', sessionId: id, title },
    text: 'What is the answer?',
  });
  assert.deepEqual(messageFrom(await rig.history(id), 'report'), {
    from: { kind: 'report', sessionId: child, title: made.title, state: 'completed' },
    text: 'The answer is 42',
  });
  assert.doesNotMatch(asked.child[0] ?? '', /"name":"ask_user_question"/);
  assert.doesNotMatch(asked.child[0] ?? '', /"name":"delegate_task"/);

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
  assert.match(result?.output ?? '', new RegExp(`${REPORT} ${child}[^]*State: done[^]*The answer is 42`));
  // It waits for nothing any more, and doesn't look as if it did until the next look for messages.
  assert.equal((await waitFor(() => rig.session(id), runEnded, 5000)).run.kind, 'completed');
  await rig.restart();
  await quiet(rig, id);
  assert.deepEqual([asked.parent.length, await rig.reports(), (await rig.list()).sessions.length], [2, 0, 2]);
  assert.deepEqual(rig.deliveries(), ['task delivered', 'report delivered']);
});

test('a message is read while a call waits for a subagent, whose report then comes as a message, also after a restart', async () => {
  await using rig = await delegating({ wait: true });
  const { id, asked } = rig;
  await rig.accepted(await rig.submit(id, { text: 'How is it going?', mode: 'steer' }));
  const next = await waitFor(() => asked.parent[1]);
  assert.match(toolResults(next)[0]?.output ?? '', /goes on with its task: the user sent a message/);
  assert.match(next, /How is it going\?/);
  await rig.waiting();
  await rig.restart();

  rig.letGo();
  assert.match(await waitFor(() => asked.parent[2]), new RegExp(`${REPORT}.*The answer is 42`));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
  assert.equal((await quiet(rig, id)).run.kind, 'completed');
  assert.deepEqual([await rig.reports(), rig.deliveries()], [1, ['task delivered', 'report delivered']]);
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
  assert.deepEqual(rig.deliveries(), ['task dropped']);
});

test('what the person has waiting in a subagent stays when its chat is stopped, and the subagent goes on with it', async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;
  const { runId } = await rig.waiting();
  await rig.accepted(await rig.submit(child, { text: 'And the question?', mode: 'followUp' }));
  await rig.cancelled(await rig.cancel(id, runId));
  rig.letGo();
  assert.match(await waitFor(() => asked.child[1]), /And the question\?/);
  assert.equal((await rig.settled(child)).run.kind, 'completed');
  await quiet(rig, id);
  assert.equal(await rig.reports(), 0, 'its parent hears no more of it');
});

test('a report that is written when its chat is stopped does not start the chat again', async () => {
  await using rig = await delegating({ wait: true });
  const { id, child, asked } = rig;
  const { run } = await rig.session(id);
  assert.ok('runId' in run);
  rig.letGo();
  // The call looks for it every half second, so it is still on its way.
  await waitFor(() => rig.deliveries().includes('report pending'), Boolean);
  await rig.cancelled(await rig.cancel(id, run.runId));
  assert.equal((await quiet(rig, id)).run.kind, 'cancelled');
  assert.deepEqual(rig.deliveries(), ['task dropped', 'report dropped']);

  // The agent learns why it never got one.
  rig.setAnswer((body) => (asked.parent.push(body), modelAnswer(model.id)));
  await rig.run(id, 'Go on');
  assert.match(asked.parent.at(-1) ?? '', new RegExp(`stopped[^"]*${child}`));
});

test('a chat that only waits for its subagents says so, and can be stopped with them', async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;
  await rig.waiting();
  assert.equal((await rig.row(id))?.run.kind, 'waiting');
  // It is free for a message all the same.
  await rig.accepted(await rig.submit(id, { text: 'What are you waiting for?' }));
  await waitFor(() => asked.parent[2]);
  const { runId } = await rig.waiting();

  await rig.cancelled(await rig.cancel(id, runId));
  assert.equal((await rig.settled(child)).run.kind, 'cancelled');
  rig.letGo();
  assert.equal((await quiet(rig, id)).run.kind, 'completed');
  assert.equal(rig.owes(), false);
});

test('a chat that waits for a subagent is settled only once it is stopped, and the subagent likewise', async () => {
  await using rig = await delegating();
  const { id, child } = rig;
  const { runId } = await rig.waiting();
  for (const one of [id, child])
    assert.deepEqual(await rig.putAwayRefusal(one), { status: 409, code: 'session_not_idle' });

  await rig.cancelled(await rig.cancel(id, runId));
  assert.equal((await rig.settled(child)).run.kind, 'cancelled');
  for (const one of [id, child]) await rig.putAway(one);
  rig.letGo();
  assert.notEqual((await quiet(rig, id)).settledAt, null);
});

test('settling a chat drops the messages that other agents have on their way to it', async () => {
  await using rig = await delegating();
  const { id, child } = rig;
  rig.letGo();
  await waitFor(rig.reports, (count) => count === 1);
  await rig.settled(id);
  const { db, sessions } = rig.services();

  // On its way, and not looked at yet.
  send(db, {
    operationId: OperationId.parse(crypto.randomUUID()),
    from: child,
    to: id,
    mode: 'followUp',
    said: fromAgent(db, child, 'One more thing'),
    call: null,
  });
  await rig.putAway(id);
  sessions.arrived(id);
  assert.notEqual((await quiet(rig, id)).settledAt, null);
  assert.equal(rig.deliveries().at(-1), 'message dropped');
});

test('a call that runs again finds its subagent, also when the model of its chat has changed', async () => {
  await using rig = await delegating({ wait: true });
  const { id, asked } = rig;
  await rig.update(id, { model: { ...model, effort: 'low' } });
  await rig.restart();
  await waitFor(() => asked.child[1]);
  rig.letGo();
  assert.match(toolResults(await waitFor(() => asked.parent[1]))[0]?.output ?? '', /The answer is 42/);
  assert.equal((await rig.list()).sessions.length, 2);
});

test("a subagent has its parent's model and effort, unless the call names others that can run", async () => {
  await using rig = await lifecycleRig();
  let answers: string[] = [];

  const delegate = (title: string, more: object = {}) =>
    call('delegate_task', { title, task: 'Say hello', isolation: 'shared', ...more });

  const calls = [
    delegate('Same'),
    delegate('Cheaper', { model: 'anthropic/claude-haiku-5-5', effort: 'low' }),
    delegate('No key', { model: 'google/gemini-4-neon' }),
    delegate('No model', { model: 'claude-haiku-5-5' }),
    delegate('No effort', { model: 'anthropic/claude-haiku-4-5', effort: 'max' }),
    delegate('No sandbox either', { model: 'claude-haiku-5-5', isolation: 'sandbox' }),
  ];

  rig.setAnswer((body) => {
    if (isSubagents(body)) return modelAnswer(model.id);
    if (toolResults(body).length > 0) answers = toolResults(body).map(({ output }) => output);

    return modelAnswer(model.id, calls.splice(0));
  });

  const { id } = await rig.create();
  await rig.update(id, { model: { ...model, effort: 'medium' } });
  await rig.accepted(await rig.submit(id, { text: 'Ask some subagents' }));
  await waitFor(() => answers.length > 0, Boolean);

  const { sessions } = await rig.list();
  const made = await Promise.all(sessions.filter((one) => one.id !== id).map((one) => rig.session(one.id)));
  assert.deepEqual(
    new Map(made.map((one) => [one.title, one.model])),
    new Map([
      ['Same', { ...model, effort: 'medium' }],
      ['Cheaper', { provider: 'anthropic', id: 'claude-haiku-5-5', effort: 'low' }],
    ]),
  );
  assert.match(answers[2] ?? '', /no key for google.* These can: anthropic\n/);
  assert.match(answers[3] ?? '', /no model claude-haiku-5-5\. `tool_call` with \{"tool":"model_list"/);
  assert.match(answers[4] ?? '', /takes no effort max, only low, medium, high\n/);
  assert.match(answers[5] ?? '', /no model claude-haiku-5-5\./, 'refused before a sandbox is looked for');
});

test('an agent lists the models of all who are paid, from cheap to dear, and a subagent runs at the one it names', async () => {
  const listed: string[] = [];

  const world = answering(({ body, results }) => {
    if (isSubagents(body)) return { text: 'Hello' };
    listed.push(...results.slice(listed.length));

    return { text: 'Asked', calls: steps.shift() ?? [] };
  });

  const steps = [
    [call('tool_call', { tool: 'model_list', arguments: {} })],
    [
      call('delegate_task', { title: 'Same', task: 'Say hello', isolation: 'shared' }),
      call('delegate_task', {
        title: 'Named',
        task: 'Say hello',
        isolation: 'shared',
        model: 'opencode-go/deepseek-v4.1-flash',
      }),
    ],
  ];

  await using rig = await lifecycleRig({ OPENCODE_API_KEY: 'fake-key' });
  rig.setAnswer(world.answer);
  rig.setIntercept(({ host, path }) => {
    if (host !== 'opencode.ai') return undefined;
    const ids = ['deepseek-v4.1-flash', 'claude-haiku-5-5', ...(path.includes('/go/') ? [] : ['gpt-6.3-astra'])];

    return Response.json({ data: ids.map((id) => ({ id })) });
  });
  const { id } = await rig.create();
  await rig.update(id, { model: PAYERS.opencode.model });
  await rig.accepted(await rig.submit(id, { text: 'Ask two subagents' }));
  const { sessions } = await waitFor(
    () => rig.list(),
    (listed) => listed.sessions.length === 3,
  );
  const made = await Promise.all(sessions.filter((one) => one.id !== id).map((one) => rig.session(one.id)));
  assert.deepEqual(
    new Map(made.map((one) => [one.title, `${one.model.provider} ${one.model.id}`])),
    new Map([
      ['Same', 'opencode gpt-6.3-astra'],
      ['Named', 'opencode-go deepseek-v4.1-flash'],
    ]),
  );
  await rig.settled(id);
  const lines = (listed[0] ?? '').split('\n');
  assert.match(lines[0] ?? '', /^You run at opencode\/gpt-6\.3-astra\./);
  assert.match(lines[2] ?? '', /^opencode\/deepseek-v4\.1-flash: 0\.12, 0\.48, low high max$/);
  assert.deepEqual(
    lines.slice(2).map((line) => line.split(':')[0]),
    [
      'opencode/deepseek-v4.1-flash',
      'anthropic/claude-haiku-5-5',
      'opencode/claude-haiku-5-5',
      'opencode-go/claude-haiku-5-5',
      'opencode-go/deepseek-v4.1-flash',
      'anthropic/claude-sonnet-5-6',
      'anthropic/claude-opus-5-6',
      'anthropic/claude-fable-5-2',
      'opencode/gpt-6.3-astra',
    ],
  );
  assert.deepEqual(world.refused, []);
});

test('a subagent starts from the branch its chat was started on', async () => {
  await using rig = await delegating({ repo: { url: 'https://github.com/octo/hello', branch: 'next' } });
  assert.deepEqual(sessionCreation(rig.services().db, rig.child)?.request.repo, {
    url: 'https://github.com/octo/hello',
    branch: 'next',
  });
});

test("stopping a subagent takes back only what is between it and its parent, and frees its parent's call", async () => {
  await using rig = await delegating({ wait: true });
  const { id, child, asked } = rig;
  const { db } = rig.services();
  const other = await rig.create();

  const sends = (from: string, kind: 'task' | 'message') =>
    send(db, {
      operationId: OperationId.parse(crypto.randomUUID()),
      from,
      to: child,
      mode: 'followUp',
      said:
        kind === 'task' ? taskFrom(db, from, { text: 'Hello', hasOwnSandbox: false }) : fromAgent(db, from, 'Hello'),
      call: null,
    });

  // Written past the server, so that nothing takes them in yet.
  for (const from of [other.id, id]) sends(from, 'message');

  const task = thread(db, child);
  assert.ok(task);
  closeTask(db, task);
  assert.deepEqual(rig.deliveries(), ['task dropped', 'message pending', 'message dropped']);
  const [result] = toolResults(await waitFor(() => asked.parent[1]));
  assert.match(result?.output ?? '', /stopped before it reported/);

  // A later task's report is a message: the call is over.
  sends(id, 'task');
  rig.services().sessions.arrived(child);
  rig.letGo();
  await waitFor(() => rig.deliveries().at(-1) === 'report delivered', Boolean);
  await waitFor(rig.reports, (count) => count === 1);
});

test('a parent hears of a subagent that the person stopped, and of one that failed', async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;
  await rig.waiting();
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
  assert.equal(messageFrom(await rig.history(child), 'message').from.sessionId, id);

  // One whose model never answers with anything.
  calls.push(call('thread_send', { session: child, message: 'And again' }));
  rig.setAnswer((body) => {
    if (isSubagents(body)) return modelAnswer(model.id, [], { text: '' });
    asked.parent.push(body);

    return modelAnswer(model.id, calls.splice(0));
  });
  const { length } = asked.parent;
  await rig.accepted(await rig.submit(id, { text: 'Once more' }));
  const isTold = (body: string) => body.split('State: failed').length === 3;
  await waitFor(() => asked.parent.slice(length).find(isTold));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
});

test('a rewind stops the subagents made in the part it cuts', async () => {
  await using rig = await delegating();
  const { id, child } = rig;
  await rig.waiting();
  await rig.rewind(id, userMessage((await rig.history(id)).entries, 'Ask a subagent').id);
  assert.equal((await waitFor(() => rig.session(child), runEnded)).run.kind, 'cancelled');
  rig.letGo();
  await quiet(rig, id);
  assert.deepEqual([rig.asked.parent.length, rig.owes()], [2, false]);
});

test('a rewind stops an older subagent at work on a task it cuts, and none at work on an earlier one', async () => {
  await using rig = await delegating();
  const { id, child, asked } = rig;
  rig.letGo();
  await waitFor(rig.reports, (count) => count === 1);
  await rig.settled(id);

  // It asks the same subagent again, whose answer is held this time.
  const again = Promise.withResolvers<void>();
  const calls = [call('thread_send', { session: child, message: 'Look again' })];
  rig.setAnswer(async (body) => {
    if (isSubagents(body)) await again.promise;
    else asked.parent.push(body);

    return modelAnswer(model.id, isSubagents(body) ? [] : calls.splice(0));
  });
  await rig.accepted(await rig.submit(id, { text: 'Ask it again' }));
  await rig.waiting();
  await rig.accepted(await rig.submit(id, { text: 'Never mind' }));
  await waitFor(() => asked.parent.at(-1)?.includes('Never mind'), Boolean);
  await rig.waiting();

  const { conversationId } = await rig.rewind(id, userMessage((await rig.history(id)).entries, 'Never mind').id);
  assert.equal(rig.owes(), true);
  const { entries } = await rig.history(id, conversationId);
  await rig.rewind(id, userMessage(entries, 'Ask it again').id, undefined, conversationId);
  assert.equal(rig.owes(), false);
  assert.equal((await waitFor(() => rig.session(child), runEnded)).run.kind, 'cancelled');
  again.resolve();
  await quiet(rig, id);
});
