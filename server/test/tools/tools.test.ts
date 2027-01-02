import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { toolResults } from '../support/provider-request.ts';
import { type Call, call, model, waitFor } from '../support/rig.ts';
import { commandIdentity, commandProgress } from '../support/sandbox-reader.ts';

test('read/write/edit and parallel bash calls use the session sandbox', async () => {
  await using rig = await lifecycleRig();

  const calls: Call[][] = [
    [{ id: 'write1', name: 'write', arguments: { path: 'src/example.txt', content: 'hello\nworld\n' } }],
    [{ id: 'read1', name: 'read', arguments: { path: '@src/example.txt', offset: 2, limit: 1 } }],
    [
      {
        id: 'edit1',
        name: 'edit',
        arguments: { path: 'src/example.txt', edits: [{ oldText: 'world', newText: 'Pi' }] },
      },
    ],
    [
      { id: 'bash1', name: 'bash', arguments: { command: 'printf first; sleep 0.5; cat src/example.txt' } },
      { id: 'bash2', name: 'bash', arguments: { command: 'printf second; sleep 0.5; printf done' } },
    ],
    [{ id: 'bash3', name: 'bash', arguments: { command: 'printf failing; exit 7' } }],
  ];

  let dispatches = 0;
  // Whether the second bash call was dispatched while the first one's dispatch was still held open.
  let overlapped: boolean | undefined;
  rig.setAnswer(() => modelAnswer(model.id, calls.shift() ?? []));

  rig.setIntercept(async (request) => {
    if (!request.path.endsWith('/commands')) return undefined;
    dispatches++;

    // Hold the first dispatch until the second arrives: calls run one after another would never send it.
    if (dispatches === 1) {
      overlapped = await waitFor(
        async () => dispatches,
        (count) => count >= 2,
        10_000,
      ).then(
        () => true,
        () => false,
      );
    }

    return undefined;
  });

  const session = await rig.create();
  await rig.run(session.id, 'Exercise the tools');

  const { bodies } = rig;
  assert.equal(calls.length, 0);
  assert.match(toolResults(bodies[2] ?? '').at(-1)?.output ?? '', /world/);
  assert.match(bodies[4] ?? '', /hello\\nPi/);
  const failed = toolResults(bodies[5] ?? '').at(-1);
  assert.equal(failed?.isError, true);
  assert.match(failed?.output ?? '', /failing/);
  assert.match(failed?.output ?? '', /exited with code 7/);
  assert.equal(dispatches, 3);
  assert.equal(overlapped, true, 'independent calls launch in parallel');

  const { entries } = await rig.history(session.id);

  // What the app's cards are made of.
  const cards = entries.flatMap((entry) => (entry.kind === 'tool' ? [entry] : []));
  const details = (name: string) => cards.findLast((card) => card.name === name)?.details;
  const edited = z.object({ patch: z.string(), firstChangedLine: z.int() }).parse(details('edit'));
  assert.match(edited.patch, /-world\n\+Pi/);
  assert.equal(edited.firstChangedLine, 2);
  const ran = z.array(z.object({ exitCode: z.int() }));
  const codes = ran.parse(cards.filter(({ name }) => name === 'bash').map((card) => card.structuredOutput));
  assert.deepEqual(codes.map(({ exitCode }) => exitCode).sort(), [0, 0, 7]);

  const history = JSON.stringify(entries);
  assert.ok(history.includes('write1'));
  assert.ok(history.includes('bash2'));
  assert.ok(bodies.every((body) => body.includes('"name":"read"') && body.includes('"name":"bash"')));
});

test('files are reached by ~ and through links, and what is no text or too large is refused', async () => {
  await using rig = await lifecycleRig();
  const edit = (path: string, oldText: string, newText: string) =>
    call('edit', { path, edits: [{ oldText, newText }] });

  const rounds: Call[][] = [
    [call('write', { path: '~/notes/a.md', content: 'one\ntwo\n' })],
    [
      call('bash', {
        command:
          "ln -s notes linked; printf 'PK\\0\\1' > zip; head -c 6000000 /dev/zero | tr '\\0' a > big; seq 2001 > many",
      }),
    ],
    [edit('notes/a.md', 'one', '1'), edit('linked/a.md', 'two', '2')],
    [call('bash', { command: 'cat ~/notes/a.md; ls -d "~" 2>&1' })],
    [call('read', { path: 'zip' })],
    [edit('big', 'a', 'b')],
    [call('read', { path: 'many' })],
  ];

  rig.setAnswer(() => modelAnswer(model.id, rounds.shift() ?? []));
  const session = await rig.create();
  await rig.run(session.id, 'Use the files');
  const outputs = toolResults(rig.bodies.at(-1) ?? '').map(({ output }) => output);
  assert.match(outputs[4] ?? '', /^1\n2\n.*No such file/);
  assert.match(outputs[5] ?? '', /zip is not a text file/);
  assert.match(outputs[6] ?? '', /over 5 MiB/);
  assert.match(outputs[7] ?? '', /Showing lines 1-2000 of 2001/);
});

test('a file anywhere in the sandbox can be used, and the model is told why one can not', async () => {
  await using rig = await lifecycleRig();
  const folder = `/tmp/anywhere-${crypto.randomUUID()}`;

  const calls = [
    call('write', { path: `${folder}/new/a.md`, content: 'one\n' }),
    call('edit', { path: `${folder}/new/a.md`, edits: [{ oldText: 'one', newText: 'two' }] }),
    call('read', { path: `${folder}/new/a.md` }),
    call('write', { path: `${folder}/new`, content: 'a folder has this name' }),
    call('edit', { path: `${folder}/gone.md`, edits: [{ oldText: 'one', newText: 'two' }] }),
  ];

  rig.setAnswer(() => modelAnswer(model.id, calls.splice(0, 1)));
  const session = await rig.create();
  await rig.run(session.id, 'Use the files');
  const outputs = toolResults(rig.bodies.at(-1) ?? '').map(({ output }) => output);
  assert.match(outputs[2] ?? '', /two/);
  assert.match(outputs[3] ?? '', new RegExp(`Could not use ${folder}/new. It is a folder`));
  assert.match(outputs[4] ?? '', new RegExp(`File not found: ${folder}/gone.md`));
});

test('an edit refuses a file in another encoding, which writing it back would damage', async () => {
  await using rig = await lifecycleRig();

  const calls = [
    call('bash', { command: "printf 'caf\\351 one\\n' > latin1.txt" }),
    call('edit', { path: 'latin1.txt', edits: [{ oldText: 'one', newText: 'two' }] }),
    call('bash', { command: 'od -An -c latin1.txt' }),
  ];

  rig.setAnswer(() => modelAnswer(model.id, calls.splice(0, 1)));
  const session = await rig.create();
  await rig.run(session.id, 'Edit it');
  const [, edited, after] = toolResults(rig.bodies.at(-1) ?? '');
  assert.match(edited?.output ?? '', /not UTF-8 text/);
  assert.match(after?.output ?? '', /351\s+o\s+n\s+e/);
});

test('what an answer asks for after an edit sees it, while calls that change no file run side by side', async () => {
  await using rig = await lifecycleRig();
  const session = await rig.create();
  await rig.run(session.id, 'Begin', rig.bash('echo old > a; echo old > b'));

  // The edits wait until the first command (which runs beside them) has read the old file.
  let first: ReturnType<typeof commandIdentity> | undefined;
  rig.setIntercept(async ({ method, path, body }) => {
    if (method === 'POST' && path.endsWith('/commands') && first === undefined) first = commandIdentity(body);

    if (method === 'POST' && path.endsWith('/file')) {
      const identity = await waitFor(async () => first);
      await waitFor(
        () => commandProgress(identity),
        (progress) => progress?.kind === 'exited',
      );
    }

    return undefined;
  });
  await rig.run(session.id, 'Use the files', [
    call('bash', { command: 'cat a' }),
    call('write', { path: 'a', content: 'new' }),
    call('edit', { path: 'b', edits: [{ oldText: 'old', newText: 'new' }] }),
    call('bash', { command: 'cat a b' }),
    call('read', { path: 'b' }),
  ]);
  assert.deepEqual(
    rig
      .results()
      .slice(-5)
      .map(({ output }) => output.trim())
      .filter((output) => /^(old|new)/.test(output)),
    ['old', 'newnew', 'new'],
  );
});
