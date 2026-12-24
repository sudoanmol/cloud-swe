// The ideas behind HARNESS_TRY that change a tool, through the server and a real sandbox.

import assert from 'node:assert/strict';
import test from 'node:test';

import { hold, lifecycleRig } from '../support/lifecycle-rig.ts';
import { type Call, call } from '../support/rig.ts';

/** A chat that tries `ideas`. `run` makes one call and gives back what the model reads of it. */
async function trying(ideas: string) {
  const rig = await lifecycleRig({ HARNESS_TRY: ideas });
  const { id } = await rig.create();

  return {
    rig,
    id,
    run: async (name: string, args: Call['arguments']) => {
      await rig.run(id, 'Go', call(name, args));

      return rig.lastOutput();
    },
    [Symbol.asyncDispose]: () => rig[Symbol.asyncDispose](),
  };
}

test('grep and glob find what Git does not ignore, and say when there is more', async () => {
  await using chat = await trying('search');
  const { run } = chat;

  await run('bash', {
    command: `mkdir -p "repo/src/it's here" repo/out .cloud-swe && cd repo && git init -q && echo out > .gitignore
      printf 'one\\nconst needle = 1;\\nthree\\n' | tee "src/it's here/a.ts" src/b.js out/c.ts ../.cloud-swe/d.ts > /dev/null
      seq 500 > src/numbers.txt`,
  });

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
  assert.equal(chat.rig.lastResult()?.isError, true);
  assert.match(await run('grep', { pattern: 'x', path: 'nowhere' }), /No such file or folder: nowhere/);

  const home = (await run('bash', { command: 'pwd' })).trim();
  assert.equal(await run('glob', { pattern: `${home}/repo/src/*.js` }), 'repo/src/b.js');
  assert.match(await run('glob', { pattern: '/etc/*.conf' }), /outside the home folder/);
});

test('stopping the run does not wait for a search', async () => {
  await using chat = await trying('search');
  const { rig, id } = chat;
  const search = hold('request', ({ body }) => body.includes('timeout 20 rg'));
  rig.setIntercept(search.intercept);

  try {
    const { runId } = await rig.accepted(await rig.send(id, 'Go', undefined, call('grep', { pattern: 'x' })));
    await search.held();
    await rig.cancelled(await rig.cancel(id, runId));
    assert.equal((await rig.settled(id)).run.kind, 'cancelled');
  } finally {
    search.release();
  }
});

test('read numbers its lines from where it starts', async () => {
  await using chat = await trying('numbers');
  await chat.run('write', { path: 'a.txt', content: 'one\ntwo\nthree\n' });
  assert.equal(await chat.run('read', { path: 'a.txt', offset: 2 }), '2\ttwo\n3\tthree');
});

test('a long output keeps its first and last lines, also when the start is only in its log', async () => {
  await using chat = await trying('head-tail');

  assert.equal((await chat.run('bash', { command: 'seq 200' })).split('\n').filter(Boolean).length, 200);

  for (const count of [201, 90_000]) {
    const output = await chat.run('bash', { command: `seq ${count}` });
    assert.match(
      output,
      new RegExp(`^1\n2\n[^]*\n80\n\\[… ${count - 200} lines, [\\d.]+[KM]?B, left out …\\]\n[^]*\n${count}\n`),
    );
    assert.match(output, /Full output: \/tmp\/\S+\.log/);
  }
});

test('a change that breaks a file says so, and one that does not says nothing', async () => {
  await using chat = await trying('checks');
  const { run } = chat;
  const edit = (path: string, oldText: string, newText: string) => run('edit', { path, edits: [{ oldText, newText }] });

  for (const [path, good, bad] of [
    ['a.json', '{ "a": 1 }', '{ "a": 1, }'],
    ['a.ts', 'enum A { B }\nexport const a = <T,>(b: T): T => b!;', 'export const a = (;'],
    ['a.tsx', 'export const A = () => <b>{1 as number}</b>;', 'export const A = () => <b>;'],
    ['a.py', 'def a():\n    return 1\n', 'def a(:\n    return 1\n'],
    ['a.sh', 'if true; then echo a; fi', 'if true; then echo a'],
  ] as const) {
    assert.doesNotMatch(await run('write', { path, content: good }), /Syntax check/, path);
    assert.match(await edit(path, good, bad), /Syntax check: \S/, path);
  }

  for (const [path, content] of [
    ['tsconfig.json', '{ "a": [1,], }'],
    ['settings.json', '{\n  // A comment\n  "a": [1,],\n}'],
    ['old.ts', '@Injectable()\nexport class A {\n  constructor(@Inject() private readonly b: B) {}\n}'],
    ['new.ts', 'export @dec class A {\n  @dec accessor b = 1;\n}'],
  ] as const)
    assert.doesNotMatch(await run('write', { path, content }), /Syntax/, path);

  // It was broken already, so this edit has nothing to do with it.
  assert.doesNotMatch(await edit('a.ts', 'const a', 'const b'), /Syntax check/);
});
