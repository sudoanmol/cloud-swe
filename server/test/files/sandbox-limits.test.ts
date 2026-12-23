import assert from 'node:assert/strict';
import test from 'node:test';

import { Changes, GitRefs } from '@cloud-swe/protocol/changes';
import { DirectoryListing, FileSearchResult } from '@cloud-swe/protocol/files';

import { DockerExecResult } from '../../src/sandboxes/docker.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { sandboxRun } from '../support/sandbox-reader.ts';
import { DOCKER, realFetch } from '../support/server.ts';

/** A session with `setup` run in its sandbox's workspace, and a reader of its routes. */
async function prepared(setup: string) {
  const rig = await lifecycleRig();
  const { id, workspace } = await rig.create();
  const run = async (script: string) => {
    const { code, output } = await sandboxRun(workspace.id, script);
    assert.equal(code, 0, output);
  };

  await run(setup);

  return {
    rig,
    id,
    run,
    read: async (path: string): Promise<unknown> => (await rig.api(`/v1/sessions/${id}/${path}`)).json(),
  };
}

const COMMIT = 'git -c user.name=Tester -c user.email=tester@example.com commit -q';

test('a folder lists 1,000 entries and a search 200 matches, and each says when there is more', async () => {
  const { rig, read, run } = await prepared(
    'mkdir -p many node_modules && touch node_modules/match-0 node_modules/hidden && cd many && seq -f match-%g 1000 | xargs touch',
  );

  await using _ = rig;
  const listed = async () => DirectoryListing.parse(await read('files?path=many'));
  const search = async (query: string) => FileSearchResult.parse(await read(`files/search?query=${query}`));
  const full = await listed();
  assert.deepEqual([full.entries.length, full.truncated], [1000, false]);
  await run('touch many/one-more');
  const cut = await listed();
  assert.deepEqual([cut.entries.length, cut.truncated], [1000, true]);

  const matches = await search('match');
  assert.deepEqual([matches.matches.length, matches.truncated], [200, true]);
  assert.ok(matches.matches.every(({ path }) => !path.includes('node_modules')));
  assert.deepEqual(await search('hidden'), { query: 'hidden', matches: [], truncated: false });
  assert.equal((await search('one-more')).truncated, false);

  // The walk's ten seconds, used up at once.
  rig.setIntercept(({ path, body, authorization }) =>
    path.endsWith('/exec') && body.includes('timeout 10 find')
      ? realFetch(new URL(path, DOCKER.DOCKER_SANDBOX_URL), {
          method: 'POST',
          headers: { Authorization: authorization ?? '', 'Content-Type': 'application/json' },
          body: body.replace('timeout 10 find', "timeout 0.01 bash -c 'sleep 1' find"),
        })
      : undefined,
  );
  assert.equal((await search('one-more')).truncated, true, 'a walk cut short says so');
});

test('changes name the old path of a renamed file, and at most 3 MB of them is read from the sandbox', async () => {
  const { rig, id, read, run } = await prepared(
    `git init -q repo && cd repo && seq 50 > old.txt && seq 60 99 > kept.txt && git add . && ${COMMIT} -m start && git mv old.txt new.txt && cp kept.txt copy.txt && git add .`,
  );

  await using _ = rig;
  rig.store(id).saveRepos([{ url: 'https://github.com/octo/repo', path: 'repo', base: true }]);
  const changes = async () => Changes.parse(await read('changes?scope=uncommitted'));

  assert.deepEqual(
    (await changes()).files.map(({ path, status, oldPath }) => [path, status, oldPath]),
    [
      ['copy.txt', 'added', null],
      ['new.txt', 'renamed', 'old.txt'],
    ],
  );

  // Names alone past the limit: 500 of over 3,300 bytes, each listed twice.
  const folder = Array.from({ length: 15 }, () => 'n'.repeat(220)).join('/');
  await run(`mkdir -p repo/${folder} && cd repo/${folder} && seq 500 | xargs touch`);
  let answered = 0;

  rig.setIntercept(async ({ path }, forward) => {
    if (!path.endsWith('/exec')) return undefined;
    const response = await forward();
    answered = DockerExecResult.parse(await response.clone().json()).stdout.length;

    return response;
  });

  const cut = await changes();
  assert.equal(cut.truncated, true);
  assert.ok(cut.files.length > 300 && cut.files.length < 502, 'the files that fit are listed');
  assert.ok(answered > 2_900_000 && answered < 3_001_000, String(answered));

  // Now the statuses alone pass the limit, before the first line count.
  await run(`cd repo/${folder} && seq 501 1000 | xargs touch`);
  const statuses = await changes();
  assert.equal(statuses.truncated, true);
  assert.ok(statuses.files.length > 300 && statuses.files.length < 1000, String(statuses.files.length));
  assert.ok(statuses.files.every(({ added, binary }) => added !== null && !binary));
  assert.ok(answered > 2_900_000 && answered < 3_001_000, String(answered));
});

test(
  'a list of 23,000 changed files that fits is whole, with the patches there is room for',
  { timeout: 60_000 },
  async () => {
    const { rig, id, read } = await prepared(
      `git init -q repo && cd repo && ${COMMIT} --allow-empty -m start && mkdir ${'d'.repeat(30)} && cd ${'d'.repeat(30)} && seq 23000 | xargs touch && git add .`,
    );

    await using _ = rig;
    rig.store(id).saveRepos([{ url: 'https://github.com/octo/repo', path: 'repo', base: true }]);
    const { files, totals, truncated } = Changes.parse(await read('changes?scope=uncommitted'));
    assert.deepEqual([totals.files, files.length, truncated], [23_000, 1000, true]);
    assert.ok(files[0]?.patch?.startsWith('diff --git '));
  },
);

test('at most 500 branches, half of them remote, and 50 commits are listed', { timeout: 60_000 }, async () => {
  const branches = (prefix: string) => `seq -f 'create refs/${prefix}%g HEAD' 501 | git update-ref --stdin`;

  const { rig, id, read } = await prepared(
    `git init -q repo && cd repo && for i in $(seq 51); do ${COMMIT} --allow-empty -m "change $i"; done && ${branches('heads/b')} && ${branches('remotes/origin/r')}`,
  );

  await using _ = rig;
  rig.store(id).saveRepos([{ url: 'https://github.com/octo/repo', path: 'repo', base: true }]);
  const { refs, commits } = GitRefs.parse(await read('changes/refs'));
  assert.equal(refs.length, 500);
  assert.equal(refs.filter(({ remote }) => remote).length, 250);
  assert.equal(commits.length, 50);
  assert.equal(commits[0]?.subject, 'change 51');
});

test('a command over 16,000 characters is refused before anything runs', { timeout: 60_000 }, async () => {
  await using rig = await lifecycleRig();

  const { id } = await rig.create();

  for (const [length, refused] of [
    [16_000, false],
    [16_001, true],
  ] as const) {
    const command = 'true '.padEnd(length, '#');
    const before = rig.dispatches().length;
    await rig.run(id, 'Run it', rig.bash(command));
    const result = rig.lastResult();
    assert.equal(result?.isError, refused, result?.output);
    assert.equal(rig.dispatches().length - before, refused ? 0 : 1);
    if (refused) assert.match(result?.output ?? '', /Invalid command/);
  }
});
