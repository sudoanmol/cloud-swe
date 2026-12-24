// Subagents that only read, in the sandbox of the chat that made them.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import { deleteNetworkSecret, putEnvironment, setNetworkSecret } from '../../src/environments/environments.ts';
import { hold, lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { isSubagents, toolResults } from '../support/provider-request.ts';
import { type Call, call, model, refusal, waitFor } from '../support/rig.ts';
import type { Settings } from '../support/server.ts';

const Tools = z.object({ tools: z.array(z.object({ name: z.string() })) });
// pi-ai adds one of its own, with two underscores in front.
const toolsIn = (body = '') =>
  Tools.parse(JSON.parse(body))
    .tools.map(({ name }) => name)
    .filter((name) => !name.startsWith('__'));

const scout = (title = 'Look around') =>
  call('delegate_task', { title, task: 'Look', isolation: 'shared_readonly', wait: true });

/** The newest session whose title is this. */
const titled = async (rig: Rig, title: string) => {
  const found = (await rig.list()).sessions.find((one) => one.title === title);
  assert.ok(found, `no session "${title}"`);

  return found.id;
};

/** A chat, and a scout of its own that has reported once and now does what a person tells it to. */
async function withScout(settings: Settings = {}) {
  const rig = await lifecycleRig(settings);
  const { id, workspace } = await rig.create();
  await rig.run(id, 'Have a look', scout());
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  const child = await titled(rig, 'Look around');

  return {
    ...rig,
    id,
    child,
    workspace,
    /** What one call of the chat's own agent gives back. */
    parent: async (command: string) => {
      await rig.run(id, 'Go', rig.bash(command));

      return rig.lastOutput();
    },
    /** What one call of the scout gives back. */
    look: async (name: string, args: Call['arguments']) => {
      await rig.run(child, 'Go', call(name, args));

      return rig.lastOutput();
    },
  };
}

test("a scout reads its parent's sandbox as it is, and has no tool that changes anything", async () => {
  // The cap would leave no place for a sandbox of its own.
  await using rig = await withScout({ MAX_SANDBOXES: '1' });
  await rig.parent('mkdir -p repo && echo "not committed" > repo/draft');
  assert.match(await rig.look('read', { path: 'repo/draft' }), /not committed/);
  assert.equal(await rig.look('grep', { pattern: 'committed' }), 'repo/draft:1:not committed');
  assert.deepEqual(toolsIn(rig.bodies.at(-1)), [
    'read',
    'grep',
    'glob',
    'skill',
    'todo',
    'thread_list',
    'thread_read',
    'thread_send',
  ]);

  const shown = await rig.session(rig.child);
  assert.deepEqual([shown.workspace.id, shown.workspace.state], [rig.workspace.id, 'running']);
  assert.equal(rig.creates().length, 1);

  // It goes on after a restart, and wakes the sandbox when it sleeps.
  await rig.restart();
  await rig.sandbox(rig.workspace.id, '/stop', '{}');
  assert.match(await rig.look('read', { path: 'repo/draft' }), /not committed/);
  assert.equal(rig.creates().length, 1);
});

test('a scout says so when the sandbox it reads is gone, and never makes one', async () => {
  await using rig = await withScout();
  await rig.parent('echo here > file');
  await rig.expire(rig.workspace.id);
  await rig.look('read', { path: 'file' });
  assert.equal(rig.lastResult()?.isError, true);
  assert.equal(rig.creates().length, 1);

  // Its parent gets a new one, which is then what the scout reads.
  await rig.parent('echo again > file');
  assert.match(await rig.look('read', { path: 'file' }), /again/);
  assert.equal((await rig.session(rig.child)).workspace.id, (await rig.session(rig.id)).workspace.id);
  assert.equal(rig.creates().length, 2);

  await rig.retire(rig.id);
  await rig.services().sweep();
  assert.equal((await rig.api(`/v1/sessions/${rig.id}`)).status, 404);
  assert.match(await rig.look('read', { path: 'file' }), /was deleted/);
  assert.equal((await refusal(await rig.api(`/v1/sessions/${rig.child}/files`))).code, 'sandbox_deleted');
  assert.equal(rig.creates().length, 2);
});

test("a scout at work keeps its parent's sandbox awake", async () => {
  await using rig = await withScout({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const gate = Promise.withResolvers<void>();

  rig.setAnswer(async () => {
    await gate.promise;

    return modelAnswer(model.id);
  });
  await rig.accepted(await rig.submit(rig.child, { text: 'Look on' }));
  await waitFor(() => rig.bodies.at(-1)?.includes('Look on'), Boolean);
  const renewals = () => rig.requests('POST', new RegExp(`${rig.workspace.id}/(ttl|resume)$`)).length;
  const seen = renewals();
  await waitFor(() => renewals() > seen + 2, Boolean);
  gate.resolve();
  await rig.settled(rig.child);
});

test("a scout at work brings the keys of its parent's sandbox up to date", async () => {
  await using rig = await withScout({ KEEPALIVE_INTERVAL_SECONDS: '1' });
  const { db } = rig.services();
  const secret = { hosts: ['api.example.test'], header: 'Authorization', format: 'Bearer {key}' };
  putEnvironment(db, 'dev');
  setNetworkSecret(db, 'dev', 'KEY', { value: 'real', ...secret });
  const store = rig.store(rig.id);
  store.saveSession({ ...store.requireSession(), environment: 'dev' });
  await rig.parent('true');
  const sent = () => rig.requests('POST', new RegExp(`${rig.workspace.id}/headers$`)).map(({ body }) => body);
  assert.match(sent().at(-1) ?? '', /api\.example\.test/);

  // Its parent's last keep-alive step, a second after its run, would bring them itself.
  await delay(2500);
  const gate = Promise.withResolvers<void>();

  rig.setAnswer(async () => {
    await gate.promise;

    return modelAnswer(model.id);
  });
  await rig.accepted(await rig.submit(rig.child, { text: 'Look on' }));
  deleteNetworkSecret(db, 'dev', 'KEY');
  await waitFor(() => !sent().at(-1)?.includes('api.example.test'), Boolean);
  gate.resolve();
  await rig.settled(rig.child);
});

test('a subagent with its own sandbox can make scouts and nothing else, and a scout nobody', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  await rig.run(id, 'Go', call('delegate_task', { title: 'Worker', task: 'Work', wait: true }));
  const worker = await titled(rig, 'Worker');

  await rig.run(worker, 'Go', call('delegate_task', { title: 'Copy', task: 'Work', isolation: 'sandbox' }));
  assert.equal(rig.lastResult()?.isError, true);
  await rig.run(worker, 'Go', call('delegate_task', { title: 'Look around', task: 'Look', wait: true }));
  assert.equal(rig.lastResult()?.isError, false, rig.lastOutput());
  assert.equal(
    (await rig.session(await titled(rig, 'Look around'))).workspace.id,
    (await rig.session(worker)).workspace.id,
  );
  assert.equal((await rig.list()).sessions.length, 3);
});

test('only so many scouts look at once', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  const gate = Promise.withResolvers<void>();
  const results: string[] = [];

  rig.setAnswer(async (body) => {
    if (isSubagents(body)) {
      await gate.promise;

      return modelAnswer(model.id);
    }

    const last = toolResults(body);
    results.splice(0, results.length, ...last.map(({ output }) => output));
    const task = { task: 'Look', isolation: 'shared_readonly' };

    const calls = [
      Array.from({ length: 8 }, (_, index) => call('delegate_task', { title: `Look ${index}`, ...task })),
      [call('delegate_task', { title: 'One too many', ...task })],
    ];

    return modelAnswer(model.id, last.length === 0 ? calls[0] : last.length === 8 ? calls[1] : []);
  });

  await rig.accepted(await rig.submit(id, { text: 'Look everywhere' }));
  assert.match(await waitFor(() => results[8]), /8 subagents are reading in your sandbox already/);
  assert.equal((await rig.list()).sessions.length, 9);
  gate.resolve();
  await rig.settled(id);
});

test('grep and glob find what Git does not ignore, and say when there is more', async () => {
  await using rig = await withScout();
  const { look: run } = rig;

  await rig.parent(`mkdir -p "repo/src/it's here" repo/out .cloud-swe && cd repo && git init -q && echo out > .gitignore
    printf 'one\\nconst needle = 1;\\nthree\\n' | tee "src/it's here/a.ts" src/b.js out/c.ts ../.cloud-swe/d.ts > /dev/null
    seq 500 > src/numbers.txt`);

  assert.equal(
    await run('grep', { pattern: 'needle\\s*=' }),
    "repo/src/b.js:2:const needle = 1;\nrepo/src/it's here/a.ts:2:const needle = 1;",
  );

  assert.equal(
    await run('grep', { pattern: 'NEEDLE', path: '~/repo/src', glob: 'src/**/*.ts', ignoreCase: true, context: 1 }),
    "repo/src/it's here/a.ts-1-one\nrepo/src/it's here/a.ts:2:const needle = 1;\nrepo/src/it's here/a.ts-3-three",
  );

  assert.equal(await run('glob', { pattern: 'src/*.js', path: 'repo' }), 'repo/src/b.js');
  const all = "repo/.gitignore\nrepo/src/b.js\nrepo/src/it's here/a.ts\nrepo/src/numbers.txt";
  assert.equal(await run('glob', { pattern: '**/*' }), all);
  assert.equal(await run('grep', { pattern: "it's; $(touch /tmp/no)" }), 'Nothing found.');

  const many = await run('grep', { pattern: '\\d', path: 'repo/src/numbers.txt' });
  assert.match(many, /numbers\.txt:100:100\n/);
  assert.doesNotMatch(many, /:101:/);
  assert.match(many, /There is more/);

  assert.match(await run('grep', { pattern: '(' }), /regex parse error/);
  assert.equal(rig.lastResult()?.isError, true);
  assert.match(await run('grep', { pattern: 'x', path: 'nowhere' }), /No such file or folder: nowhere/);

  const home = (await rig.parent('pwd')).trim();
  assert.equal(await run('glob', { pattern: `${home}/repo/src/*.js` }), 'repo/src/b.js');
  assert.match(await run('glob', { pattern: '/etc/*.conf' }), /outside the home folder/);
});

test('stopping the run does not wait for a search', async () => {
  await using rig = await withScout();
  const search = hold('request', ({ body }) => body.includes('timeout 20 rg'));
  rig.setIntercept(search.intercept);

  try {
    const sent = await rig.send(rig.child, 'Go', undefined, call('grep', { pattern: 'x' }));
    const { runId } = await rig.accepted(sent);
    await search.held();
    await rig.cancelled(await rig.cancel(rig.child, runId));
    assert.equal((await rig.settled(rig.child)).run.kind, 'cancelled');
  } finally {
    search.release();
  }
});
