// A chat and its subagents, which all work in one sandbox.

import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import {
  deleteNetworkSecret,
  putEnvironment,
  setNetworkSecret,
  setVariable,
} from '../../src/environments/environments.ts';
import { knownSecrets } from '../../src/sessions/session-host.ts';
import { background, commands, FAST_COMMANDS } from '../support/background-rig.ts';
import { baseRepo } from '../support/fakes.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { isSubagents, toolResults } from '../support/provider-request.ts';
import { type Call, call, model, refusal, waitFor } from '../support/rig.ts';
import { sandboxFile, sandboxRun } from '../support/sandbox-reader.ts';
import type { Settings } from '../support/server.ts';

const Tools = z.object({ tools: z.array(z.object({ name: z.string() })) });
// pi-ai adds one of its own, with two underscores in front.
const toolsIn = (body = '') =>
  Tools.parse(JSON.parse(body))
    .tools.map(({ name }) => name)
    .filter((name) => !name.startsWith('__'));

/** The newest session whose title is this. */
const titled = async (rig: Rig, title: string) => {
  const found = (await rig.list()).sessions.find((one) => one.title === title);
  assert.ok(found, `no session "${title}"`);

  return found.id;
};

/** A chat and subagents of its own, which have reported once and now do what a person tells them to. */
async function family(titles: readonly string[] = ['Look around'], settings: Settings = {}) {
  const rig = await lifecycleRig(settings);
  const { id, workspace } = await rig.create();
  const children: string[] = [];

  for (const title of titles) {
    await rig.run(id, 'Get help', call('delegate_task', { title, task: 'Look', isolation: 'shared', wait: true }));
    assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
    assert.doesNotMatch(rig.lastOutput(), /last commit/);
    children.push(await titled(rig, title));
  }

  const [child] = children;
  assert.ok(child);

  /** What one call of a chat's agent gives back. */
  const use = async (chat: string, name: string, args: Call['arguments']) => {
    await rig.run(chat, 'Go', call(name, args));

    return rig.lastOutput();
  };

  return {
    ...rig,
    id,
    child,
    children,
    workspace,
    use,
    sh: (chat: string, command: string) => use(chat, 'bash', { command }),
  };
}

/** Starts a command in each chat that says it started and then goes on for long, and returns the runs. */
async function busy(rig: Awaited<ReturnType<typeof family>>, chats: readonly string[]) {
  rig.setAnswer((body) => {
    const name = /Start (\w+)/.exec(body)?.[1] ?? '';
    const command = `trap 'echo end > ended-${name}' EXIT; echo $$ > started-${name}; sleep 60 & wait`;

    return modelAnswer(
      model.id,
      toolResults(body).some(({ output }) => output.includes('cancelled')) ? [] : [rig.bash(command)],
    );
  });

  return Promise.all(
    chats.map(async (chat, index) => {
      const { runId } = await rig.accepted(await rig.submit(chat, { text: `Start number${index}` }));
      const pid = (await waitFor(() => sandboxFile(rig.workspace.id, `started-number${index}`))).trim();

      return { chat, runId, runs: async () => (await sandboxRun(rig.workspace.id, `kill -0 ${pid}`)).code === 0 };
    }),
  );
}

test("a subagent works in its parent's sandbox, with its tools and its files as they are", async () => {
  await using rig = await family();
  const { id, child, workspace } = rig;
  await rig.sh(id, 'mkdir -p repo && echo "not committed" > repo/draft');
  assert.match(await rig.use(child, 'read', { path: 'repo/draft' }), /not committed/);
  const own = toolsIn(rig.bodies.at(-1));
  assert.deepEqual(
    ['read', 'write', 'edit', 'bash', 'git_clone', 'tool_search', 'tool_call'].filter((name) => !own.includes(name)),
    [],
  );
  // One level, and the account the sandbox acts for on GitHub is its parent's to change.
  assert.ok(!own.includes('delegate_task'));
  assert.match(await rig.use(child, 'thread_list', {}), /made you/);

  // A variable would reach every chat with the environment.
  for (const name of ['git_set_base_repo', 'set_environment_variable', 'task_cancel']) {
    assert.match(await rig.use(child, name, {}), new RegExp(`Tool ${name} is not available`));
    assert.doesNotMatch(await rig.use(child, 'tool_search', { query: name }), new RegExp(`"name":"${name}"`));
  }

  await rig.use(child, 'write', { path: 'repo/draft', content: 'changed by the subagent\n' });
  assert.equal(await rig.sh(id, 'cat repo/draft'), 'changed by the subagent\n');

  const shown = await rig.session(child);
  assert.deepEqual([shown.workspace.id, shown.workspace.state], [workspace.id, 'running']);

  // It goes on after a restart, and wakes the sandbox when it sleeps.
  await rig.restart();
  await rig.sandbox(workspace.id, '/stop', '{}');
  assert.match(await rig.sh(child, 'cat repo/draft'), /changed by/);
  assert.equal(rig.creates().length, 1);

  // No other chat gets it.
  const other = await rig.create();
  assert.equal(await rig.sh(other.id, 'cat repo/draft 2>/dev/null || echo nothing'), 'nothing\n');
  assert.notEqual((await rig.session(other.id)).workspace.id, workspace.id);
});

test('a subagent with a worktree works in a copy of the checkout, and its report says how to take the work', async () => {
  await using rig = await family();
  const { id, workspace } = rig;
  const apart = (title: string) =>
    rig.use(id, 'delegate_task', { title, task: 'Fix', isolation: 'worktree', wait: true });
  assert.match(await apart('Too early'), /needs a base repository/);
  await assert.rejects(titled(rig, 'Too early'));

  putEnvironment(rig.services().db, 'dev');
  setVariable(rig.services().db, 'dev', 'PLAIN', 'first', { kind: 'client' });
  const parent = rig.store(id);
  parent.saveSession({ ...parent.requireSession(), environment: 'dev' });
  parent.saveRepos(baseRepo('https://github.com/octo/app', 'app'));
  const identity = 'git config user.name t && git config user.email t@t';
  await rig.sh(
    id,
    `git init -q app && cd app && ${identity} && echo Rule > AGENTS.md && touch .gitkeep && git add -A && git commit -qm A`,
  );
  await rig.sh(
    id,
    'cd app && echo local > .git/info/exclude && echo ignored > local && echo Draft >> AGENTS.md && touch b c d e f',
  );
  const look = 'cd app && GIT_OPTIONAL_LOCKS=0 git status --porcelain && sha256sum .git/index';
  // Git would note the new time in its index.
  await rig.sh(id, 'touch -d 2020-01-01 app/.gitkeep');
  const before = await rig.sh(id, look);

  const report = await apart('Fix it');
  const child = await titled(rig, 'Fix it');
  const { path = '', branch } = rig.store(child).requireSession().worktree ?? {};
  assert.match(path, /^app-fix-it-[0-9a-f]{8}$/);
  const first = rig.bodies.find((body) => body.includes(`You work in \`~/${path}\``)) ?? '';
  assert.match(first, /Rule/);
  assert.doesNotMatch(first, /Draft/);
  assert.match(report, /these changes of yours aren't there: AGENTS\.md, b, c, d, e, and 1 more\.$/);
  assert.match(first, /in a Git worktree of your own/);

  await rig.use(child, 'write', { path: 'new.txt', content: 'by the subagent\n' });
  await rig.use(child, 'edit', { path: 'AGENTS.md', edits: [{ oldText: 'Rule', newText: 'Final' }] });
  assert.equal(await rig.use(child, 'read', { path: '~/app/AGENTS.md' }), 'Rule\nDraft\n');
  assert.equal(
    await rig.sh(child, 'git status --short --branch; cat local; echo $PLAIN'),
    `## ${branch}\n M AGENTS.md\n?? new.txt\nignored\nfirst\n`,
  );
  assert.equal(await rig.sh(id, look), before);
  // The app shows the subagent's files, and its parent's for the parent.
  assert.deepEqual((await rig.session(child)).repos, [{ url: 'https://github.com/octo/app', path, base: true }]);
  assert.match(await (await rig.api(`/v1/sessions/${child}/changes?scope=uncommitted`)).text(), /new\.txt/);
  assert.doesNotMatch(await (await rig.api(`/v1/sessions/${id}/changes?scope=uncommitted`)).text(), /new\.txt/);
  assert.ok((await rig.use(id, 'task_cancel', { session: child })).includes(`\`${branch}\``));

  // Also after a restart, with the sandbox asleep, and in the background. It sees a variable as it is now.
  await rig.restart();
  await rig.sandbox(workspace.id, '/stop', '{}');
  setVariable(rig.services().db, 'dev', 'PLAIN', 'second', { kind: 'client' });
  assert.equal(await rig.sh(child, 'basename $PWD; echo $PLAIN'), `${path}\nsecond\n`);
  await rig.use(child, 'bash', { command: 'pwd > where', background: true, wake: true });
  await waitFor(() => sandboxFile(workspace.id, `${path}/where`));
  await rig.sh(child, 'rm where && git add -A && git commit -qm Work');

  await rig.sh(id, 'cd app && git checkout -q AGENTS.md');
  const take = /This takes them: `([^`]+)`/.exec(report)?.[1] ?? '';
  await rig.sh(id, take);
  assert.equal(
    await rig.sh(id, 'cd app && cat AGENTS.md new.txt; git log --format=%s'),
    'Final\nby the subagent\nWork\nA\n',
  );

  // With the worktree gone, nothing that is meant for it reaches another folder. Then it starts where its parent does.
  await rig.sh(id, /remove both: `([^`]+)`/.exec(report)?.[1] ?? '');
  // So it is for every call of one answer.
  const lost = () => call('write', { path: 'lost.txt', content: 'lost' });
  await rig.run(child, 'Go', [lost(), lost()]);
  const refusals = toolResults(rig.bodies.at(-1) ?? '').slice(-2);
  assert.ok(refusals.length === 2 && refusals.every(({ output }) => output.includes('is gone, so nothing was done')));
  assert.equal(await rig.sh(id, 'ls -d app-* lost.txt app/lost.txt 2>/dev/null || true'), '');
  assert.equal(await rig.sh(child, 'pwd'), await rig.sh(id, 'pwd'));
});

test('agents that run commands at once each get the result of their own', async () => {
  await using rig = await family(['One', 'Two']);
  const chats = [rig.id, ...rig.children];

  rig.setAnswer((body) => {
    const name = /Say (\w+)/.exec(body)?.[1] ?? '';
    // Each waits until all of them run.
    const command = `touch here-${name}; until [ $(ls here-* | wc -l) = 3 ]; do sleep 0.1; done; echo I am ${name}`;
    const [result] = toolResults(body).slice(-1);
    const isDone = result?.output.includes('I am');

    return modelAnswer(model.id, isDone ? [] : [rig.bash(command)], { text: `${name} read: ${result?.output}` });
  });

  await Promise.all(
    chats.map(async (chat, index) => rig.accepted(await rig.submit(chat, { text: `Say name${index}` }))),
  );

  for (const [index, chat] of chats.entries()) {
    assert.equal((await rig.settled(chat)).run.kind, 'completed');
    const body = rig.bodies.findLast((one) => one.includes(`Say name${index}`));
    assert.equal(toolResults(body ?? '').at(-1)?.output, `I am name${index}\n`);
  }
});

test("a stop ends a chat's own commands, and none of another chat's in the sandbox", async () => {
  await using rig = await family(['One', 'Two']);
  const [one, two] = rig.children;
  assert.ok(one && two);
  const [parent, first, second] = await busy(rig, [rig.id, one, two]);
  assert.ok(parent && first && second);

  await rig.cancelled(await rig.cancel(one, first.runId));
  assert.equal((await rig.settled(one)).run.kind, 'cancelled');
  assert.deepEqual(await Promise.all([parent, first, second].map(({ runs }) => runs())), [true, false, true]);

  // The person started the second one's run, so it owes no report and isn't its parent's to stop.
  await rig.cancelled(await rig.cancel(rig.id, parent.runId));
  assert.equal((await rig.settled(rig.id)).run.kind, 'cancelled');
  assert.deepEqual(await Promise.all([parent, second].map(({ runs }) => runs())), [false, true]);
});

test('stopping a chat ends the commands that its subagents run for it', async () => {
  await using rig = await family();
  const { id, child, workspace } = rig;

  rig.setAnswer((body) =>
    modelAnswer(model.id, [
      isSubagents(body)
        ? rig.bash('echo $$ > pid; sleep 60')
        : call('thread_send', { session: child, message: 'Go on' }),
      ...(isSubagents(body) ? [] : [rig.bash('sleep 60')]),
    ]),
  );
  const { runId } = await rig.accepted(await rig.submit(id, { text: 'Have it go on' }));
  const pid = (await waitFor(() => sandboxFile(workspace.id, 'pid'))).trim();
  await rig.cancelled(await rig.cancel(id, runId));
  for (const chat of [id, child]) assert.equal((await rig.settled(chat)).run.kind, 'cancelled');
  assert.notEqual((await sandboxRun(workspace.id, `kill -0 ${pid}`)).code, 0);
});

test('a chat can read and stop what its subagent left running, and no other chat can', async () => {
  await using rig = await lifecycleRig(FAST_COMMANDS);
  const { id } = await rig.create();
  const task = call('delegate_task', { title: 'Serve', task: 'Start the server', isolation: 'shared', wait: true });

  rig.setAnswer((body) => {
    const isFirst = toolResults(body).length === 0;
    const [first] = isSubagents(body) ? [background('echo up; exec sleep 60')] : [task];

    return modelAnswer(model.id, isFirst && first ? [first] : []);
  });
  await rig.run(id, 'Have it served');
  const command = /left these running in your sandbox[^]*<quoted>\n([0-9a-f-]{36}): "echo up; exec sleep 60"/.exec(
    rig.lastOutput(),
  )?.[1];
  assert.ok(command, rig.lastOutput());
  rig.setAnswer(undefined);

  const use = async (chat: string, name: string, asked = command) => {
    await rig.run(chat, 'Go', call(name, { id: asked }));

    return rig.lastOutput();
  };

  const other = await rig.create();
  await rig.run(
    id,
    'Get help',
    call('delegate_task', { title: 'Beside', task: 'Look', isolation: 'shared', wait: true }),
  );
  const [child, beside] = [await titled(rig, 'Serve'), await titled(rig, 'Beside')];
  await rig.run(id, 'Go', background('sleep 60'));
  const [parents] = await commands(rig, id);
  assert.ok(parents);

  for (const name of ['bash_output', 'bash_stop']) {
    for (const chat of [other.id, beside]) assert.match(await use(chat, name), /No background command/);
    assert.match(await use(child, name, parents.id), /No background command/);
  }

  await rig.run(id, 'Go', call('task_cancel', { session: child }));
  assert.match(rig.lastOutput(), new RegExp(`is stopped[^]*${command}: "echo up`));
  assert.match(await use(id, 'bash_output'), /: running\.[^]*\nup\n/);
  assert.match(await use(id, 'bash_stop'), /stopped by the agent/);
  const [left] = await commands(rig, child);
  assert.equal(left?.state, 'exited');
});

test("a stop of a subagent's command that could not be sent is sent again", async () => {
  await using rig = await family(undefined, { ...FAST_COMMANDS, KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { id, child, workspace } = rig;
  await rig.run(child, 'Serve it', background('echo $$ > pid; exec sleep 60'));
  const [command] = await commands(rig, child);
  assert.ok(command);
  // Wait for the subagent's post-run keep-alive job to finish before intercepting cancel.
  await waitFor(() => !rig.services().sessions.get(child)?.['keepAlive'].active, Boolean);

  rig.setIntercept(({ path, body }) =>
    path.endsWith('/file') && body.includes('.cancel') ? new Response('unreachable', { status: 503 }) : undefined,
  );
  assert.match(await rig.use(id, 'bash_stop', { id: command.id }), /stop requested/);
  rig.setIntercept(() => undefined);
  await rig.run(id, 'Go on');
  await waitFor(
    () => sandboxRun(workspace.id, 'kill -0 $(cat pid)'),
    ({ code }) => code !== 0,
  );
});

test('a subagent whose command its parent stops is told of the end, and still reports', async () => {
  await using rig = await lifecycleRig(FAST_COMMANDS);
  const { id } = await rig.create();
  const heard: string[] = [];
  let next = [call('delegate_task', { title: 'Build', task: 'Build it', isolation: 'shared' })];

  rig.setAnswer((body) => {
    if (!isSubagents(body)) return modelAnswer(model.id, next.splice(0));
    heard.push(body);

    return modelAnswer(model.id, heard.length === 1 ? [call('bash', { command: 'sleep 60', wait: 1 })] : []);
  });
  await rig.accepted(await rig.submit(id, { text: 'Have it built' }));
  const child = await waitFor(async () => (await rig.list()).sessions.find(({ title }) => title === 'Build')?.id);
  await waitFor(
    () => rig.session(child),
    ({ run }) => run.kind === 'waiting',
  );
  const [command] = await commands(rig, child);
  assert.ok(command);

  next = [call('bash_stop', { id: command.id })];
  await rig.accepted(await rig.submit(id, { text: 'Stop that' }));
  assert.match(await waitFor(() => heard[2]), /stopped by the agent/);
  await waitFor(() => rig.bodies.find((body) => body.includes('Report of your subagent')));
  assert.equal((await rig.settled(id)).run.kind, 'completed');
});

test('when the sandbox is replaced, each chat that worked in it is told once', async () => {
  await using rig = await family(['One', 'Two']);
  const { id, children, workspace } = rig;
  const [one, two] = children;
  assert.ok(one && two);
  await rig.sh(id, 'echo here > file');
  await rig.expire(workspace.id);

  // A message to any of them brings a new one, for all.
  assert.match(await rig.sh(one, 'cat file || echo gone'), /gone/);
  const { workspace: next } = await rig.session(id);
  assert.notEqual(next.id, workspace.id);
  assert.deepEqual(await Promise.all(children.map(async (chat) => (await rig.session(chat)).workspace.id)), [
    next.id,
    next.id,
  ]);

  for (const chat of [two, id, one]) {
    await rig.run(chat, 'Still there?');
    assert.equal(rig.bodies.at(-1)?.split('this is a new, empty one').length, 2, chat);
  }
  assert.equal(rig.creates().length, 2);

  // Also when all of them are written to at the same moment.
  await rig.expire(next.id);
  const all = [id, one, two];
  await Promise.all(all.map(async (chat) => rig.accepted(await rig.submit(chat, { text: `Now ${chat}` }))));

  for (const chat of all) {
    assert.equal((await rig.settled(chat)).run.kind, 'completed');
    const body = rig.bodies.findLast((one) => one.includes(`Now ${chat}`));
    assert.equal(body?.split('this is a new, empty one').length, 3, chat);
  }
  assert.equal(rig.creates().length, 3);
});

test('when the sandbox is replaced for one chat, another that waits for a command in it is woken', async () => {
  // Late enough that none of them finds the deleted sandbox by itself.
  await using rig = await family(['One', 'Two'], { ...FAST_COMMANDS, COMMAND_RECONCILE_MS: '3000000' });
  const [one, two] = rig.children;
  assert.ok(one && two);

  // The one that brings the new sandbox is woken as well: its message could still be refused.
  const chats = [rig.id, one, two];

  for (const chat of chats) {
    await rig.accepted(await rig.send(chat, 'Build', undefined, call('bash', { command: 'sleep 60', wait: 1 })));
    await waitFor(
      () => rig.session(chat),
      ({ run }) => run.kind === 'waiting',
    );
  }

  await rig.expire(rig.workspace.id);
  await rig.accepted(await rig.submit(one, { text: 'Look again' }));

  for (const chat of chats) {
    assert.equal((await rig.settled(chat)).run.kind, 'completed');
    assert.equal((await commands(rig, chat))[0]?.state, 'lost');
    const { entries } = await rig.history(chat);
    assert.equal(entries.filter((entry) => entry.kind === 'message' && entry.from?.kind === 'command').length, 1);
  }
});

test('a chat is deleted with its subagents, and not while one of them works', async () => {
  await using rig = await family();
  const letGo = await thinking(rig, rig.child);
  assert.deepEqual(await rig.removeRefusal(rig.id), { status: 409, code: 'session_not_idle' });
  assert.equal(await rig.boxState(rig.workspace.id), 'running');
  await letGo();

  await rig.remove(rig.id);
  await rig.services().sweep();
  for (const one of [rig.id, rig.child]) assert.equal((await rig.api(`/v1/sessions/${one}`)).status, 404);
  assert.equal(await rig.boxState(rig.workspace.id), 'deleted');
});

test('a subagent whose chat is gone still answers, without a sandbox', async () => {
  await using rig = await family();
  // No client can do it: a chat takes its subagents along.
  rig.services().sessions.get(rig.id)?.deleteRow();
  await rig.services().sweep();
  assert.match(await rig.sh(rig.child, 'true'), /was deleted/);
  assert.equal((await refusal(await rig.api(`/v1/sessions/${rig.child}/files`))).code, 'sandbox_deleted');
  assert.equal(rig.creates().length, 1);
});

/** Has a chat work until `letGo`, without a command. */
async function thinking(rig: Rig, chat: string) {
  const gate = Promise.withResolvers<void>();

  rig.setAnswer(async () => {
    await gate.promise;

    return modelAnswer(model.id);
  });
  await rig.accepted(await rig.submit(chat, { text: 'Look on' }));
  await waitFor(() => rig.bodies.at(-1)?.includes('Look on'), Boolean);

  return () => {
    gate.resolve();

    return rig.settled(chat);
  };
}

test('a subagent at work keeps the sandbox awake, also after its parent ended', async () => {
  await using rig = await family(undefined, { KEEPALIVE_INTERVAL_SECONDS: '1' });
  const letGo = await thinking(rig, rig.child);
  const renewals = () => rig.requests('POST', new RegExp(`${rig.workspace.id}/(ttl|resume)$`)).length;
  const seen = renewals();
  await waitFor(() => renewals() > seen + 2, Boolean);
  await letGo();
});

test('a subagent at work brings the keys of the sandbox up to date', async () => {
  await using rig = await family(undefined, { KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { db } = rig.services();
  const secret = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  putEnvironment(db, 'dev');
  setNetworkSecret(db, 'dev', 'KEY', { value: 'real', ...secret });

  for (const chat of [rig.id, rig.child]) {
    const store = rig.store(chat);
    store.saveSession({ ...store.requireSession(), environment: 'dev' });
  }
  await rig.sh(rig.id, 'true');
  const sent = () => rig.requests('POST', new RegExp(`${rig.workspace.id}/headers$`)).map(({ body }) => body);
  assert.match(sent().at(-1) ?? '', /api\.example\.test/);

  // Wait for the parent's post-run keep-alive job to finish so only the child's run can sync headers.
  await waitFor(() => !rig.services().sessions.get(rig.id)?.['keepAlive'].active, Boolean);
  const letGo = await thinking(rig, rig.child);
  deleteNetworkSecret(db, 'dev', 'KEY');
  await waitFor(() => !sent().at(-1)?.includes('api.example.test'), Boolean);
  await letGo();
});

test('a chat that gets another environment has its variables and keys at once, and its subagents have too', async () => {
  await using rig = await family();
  const { db } = rig.services();
  const place = { header: 'Authorization', format: 'Bearer {key}' };
  putEnvironment(db, 'dev');
  setVariable(db, 'dev', 'PLACE', 'the old place', { kind: 'client' });
  setNetworkSecret(db, 'dev', 'KEY', { value: 'old', hosts: ['old.example.test'], ...place });
  putEnvironment(db, 'live');
  setVariable(db, 'live', 'PLACE', 'the new place', { kind: 'client' });
  setNetworkSecret(db, 'live', 'KEY', { value: 'new', hosts: ['new.example.test'], ...place });
  const change = (environment: string | null) => rig.update(rig.id, { environment });
  const sent = () => rig.requests('POST', new RegExp(`${rig.workspace.id}/headers$`)).at(-1)?.body ?? '';

  await change('dev');
  assert.match(await rig.sh(rig.id, 'echo $PLACE'), /the old place/);
  assert.match(sent(), /old\.example\.test/);

  // With no command starting.
  await change('live');
  await waitFor(() => /new\.example\.test/.test(sent()) && !/old\.example\.test/.test(sent()), Boolean);
  assert.match(await rig.sh(rig.child, 'echo $PLACE'), /the new place/);
  assert.match(rig.bodies.at(-1) ?? '', /uses the environment `live`/);
  assert.match(await rig.sh(rig.id, 'echo $PLACE'), /the new place/);
  assert.match(rig.bodies.at(-1) ?? '', /The environment changed\. It is now/);
  // The transcript still has a value of the one before.
  assert.ok(knownSecrets(rig.services(), rig.id).includes('the old place'));

  await change(null);
  await waitFor(() => !/example\.test/.test(sent()), Boolean);
  assert.match(await rig.sh(rig.id, 'echo "[$PLACE]"'), /\[\]/);
  assert.match(rig.bodies.at(-1) ?? '', /has no environment any more/);
});

test('only so many subagents work in a sandbox at once, however they are started', async () => {
  await using rig = await family(['Idle']);
  const { id, child } = rig;
  const gate = Promise.withResolvers<void>();
  const results: string[] = [];
  const make = (title: string) => call('delegate_task', { title, task: 'Look', isolation: 'shared' });

  rig.setAnswer(async (body) => {
    if (isSubagents(body)) {
      await gate.promise;

      return modelAnswer(model.id);
    }

    // The first result is that of the call that made the idle one.
    const last = toolResults(body).slice(1);
    results.splice(0, results.length, ...last.map(({ output }) => output));

    if (last.length === 0)
      return modelAnswer(
        model.id,
        [1, 2, 3, 4].map((index) => make(`Look ${index}`)),
      );

    const more = [make('One too many'), call('thread_send', { session: child, message: 'Look again' })];

    return modelAnswer(model.id, last.length === 4 ? more : []);
  });

  await rig.accepted(await rig.submit(id, { text: 'Look everywhere' }));
  await waitFor(() => results[5]);
  for (const refused of results.slice(4)) assert.match(refused, /4 subagents are at work in your sandbox already/);
  assert.equal((await rig.list()).sessions.length, 6);
  gate.resolve();
  await rig.settled(id);
});
