/**
 * Path: server/test/sandbox-reads.test.ts
 * Used by: bun run test.
 * Purpose: The app's read-only looks into a running sandbox: listing, searching and reading files inside the workspace only, and a cloned repository's changes and refs for each scope, whatever diff prefixes the repository sets, without touching the checkout, waking a sleeping sandbox first.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { Changes, GitRefs } from '@cloud-swe/protocol/changes';
import { DirectoryListing, FileContent, FileSearchResult } from '@cloud-swe/protocol/files';

import { DockerWorkspaceInfo } from '../src/workspaces/docker.ts';
import { createSession, gitServer } from './git-env.ts';
import { FakeGitHub } from './github-fake.ts';
import { waitFor } from './rig.ts';
import { sandboxFile, sandboxRun } from './sandbox-reader.ts';

// The sandbox double's own routes, past the server.
const double = (id: string, action: string, init: RequestInit = {}) =>
  fetch(new URL(`/workspaces/${id}${action}`, process.env.DOCKER_SANDBOX_URL), {
    ...init,
    headers: { Authorization: 'Bearer ' + process.env.DOCKER_SANDBOX_TOKEN, 'Content-Type': 'application/json' },
  });

// The clone's `feature` branch has one commit, then two edited files, a file turned into a link, an untracked file and
// an untracked binary file.
const SETUP = [
  'cd hello',
  'git config user.email tester@example.com && git config user.name Tester',
  'git checkout -q -b feature',
  "printf 'one\\ntwo\\n' > a.txt && printf 'b\\n' > b.txt && printf 'l\\n' > link.txt",
  "git add a.txt b.txt link.txt && git commit -qm 'Add a'",
  "printf 'hi\\nworld\\n' > README && printf 'b2\\n' > b.txt",
  'rm link.txt && ln -s README link.txt',
  "printf 'new\\n' > untracked.txt",
  "printf '\\000\\001\\002' > blob.bin",
  "mkdir -p ../docs && printf 'note\\n' > ../docs/note.md",
  'ln -s /etc/passwd ../escape',
  'head -c 1100000 /dev/zero | tr "\\000" a > ../big.txt',
].join(' && ');

test('files and changes are read from a running sandbox, inside the workspace only', { timeout: 120_000 }, async () => {
  const fake = await FakeGitHub.create();
  await fake.repo('octo', 'hello');
  const server = await gitServer(fake);
  let workspace = '';

  const read = async (path: string, status = 200) => {
    const response = await server.api(path);
    const body: unknown = await response.json();
    assert.equal(response.status, status, `${path}: ${JSON.stringify(body)}`);

    return body;
  };

  const refused = async (path: string, status: number) => ApiError.parse(await read(path, status)).error.code;

  try {
    const session = await createSession(server.api, 'https://github.com/octo/hello');
    workspace = session.workspace.id;
    await waitFor(() => sandboxFile(workspace, 'hello/README'));
    const setup = await sandboxRun(workspace, SETUP);
    assert.equal(setup.code, 0, setup.output);

    const base = `/v1/sessions/${session.id}`;

    // Files: one folder at a time, directories first, the server's own folder hidden.
    const root = DirectoryListing.parse(await read(`${base}/files`));
    const names = root.entries.map((entry) => entry.name);
    assert.ok(names.indexOf('hello') < names.indexOf('big.txt'));
    assert.ok(!names.includes('.cloud-swe'));
    assert.equal(root.entries.find((entry) => entry.name === 'escape')?.kind, 'symlink');

    const hello = DirectoryListing.parse(await read(`${base}/files?path=hello`));
    assert.deepEqual(
      hello.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path),
      ['hello/a.txt', 'hello/b.txt', 'hello/blob.bin', 'hello/README', 'hello/untracked.txt'],
    );

    assert.equal(await refused(`${base}/files?path=missing`, 404), 'path_not_found');
    assert.equal(await refused(`${base}/files?path=.cloud-swe`, 404), 'path_not_found');
    assert.equal(await refused(`${base}/files?path=../etc`, 400), 'invalid_request');

    const search = FileSearchResult.parse(await read(`${base}/files/search?query=readme`));
    assert.deepEqual(
      search.matches.map((match) => match.path),
      ['hello/README'],
    );
    // Nothing under .git or .cloud-swe is searched.
    assert.deepEqual(FileSearchResult.parse(await read(`${base}/files/search?query=HEAD`)).matches, []);

    assert.deepEqual(FileContent.parse(await read(`${base}/files/content?path=hello/README`)), {
      kind: 'text',
      path: 'hello/README',
      size: 9,
      text: 'hi\nworld\n',
    });

    assert.equal(FileContent.parse(await read(`${base}/files/content?path=hello/blob.bin`)).kind, 'binary');
    assert.deepEqual(FileContent.parse(await read(`${base}/files/content?path=big.txt`)), {
      kind: 'too_large',
      path: 'big.txt',
      size: 1_100_000,
      limit: 1_048_576,
    });

    // A link out of the workspace, and the server's own files, read as missing.
    assert.equal(await refused(`${base}/files/content?path=escape`, 404), 'path_not_found');
    assert.equal(await refused(`${base}/files/content?path=.cloud-swe/git.config`, 404), 'path_not_found');

    // Changes: the branch against origin/main by default, with the commit, the edit and both untracked files.
    const summary = Changes.parse(await read(`${base}/changes?patches=false`));
    assert.equal(summary.repo, 'hello');
    assert.equal(summary.base?.ref, 'origin/main');
    assert.deepEqual(summary.totals, { files: 6, added: 7, removed: 1 });

    assert.deepEqual(
      summary.files.map(({ path, status, added, removed, binary, patch }) => ({
        path,
        status,
        added,
        removed,
        binary,
        patch,
      })),
      [
        { path: 'README', status: 'modified', added: 2, removed: 1, binary: false, patch: null },
        { path: 'a.txt', status: 'added', added: 2, removed: 0, binary: false, patch: null },
        { path: 'b.txt', status: 'added', added: 1, removed: 0, binary: false, patch: null },
        { path: 'blob.bin', status: 'added', added: null, removed: null, binary: true, patch: null },
        { path: 'link.txt', status: 'added', added: 1, removed: 0, binary: false, patch: null },
        { path: 'untracked.txt', status: 'added', added: 1, removed: 0, binary: false, patch: null },
      ],
    );

    const full = Changes.parse(await read(`${base}/changes`));
    const readme = full.files.find((file) => file.path === 'README')?.patch ?? '';
    assert.ok(readme.startsWith('diff --git a/README b/README\n'), readme);
    assert.ok(readme.includes('-hello\n+hi\n+world\n'), readme);
    assert.ok(full.files.find((file) => file.path === 'untracked.txt')?.patch?.includes('+new'));
    assert.deepEqual(Changes.parse(await read(`${base}/changes?base=main&patches=false`)).totals, summary.totals);

    // A file turned into a link is one change with two patch blocks, and every later file still gets its own patch.
    const uncommitted = Changes.parse(await read(`${base}/changes?scope=uncommitted`));
    assert.equal(uncommitted.base?.ref, 'HEAD');

    assert.deepEqual(
      uncommitted.files.map((file) => [file.path, file.status]),
      [
        ['README', 'modified'],
        ['b.txt', 'modified'],
        ['blob.bin', 'added'],
        ['link.txt', 'type_changed'],
        ['untracked.txt', 'added'],
      ],
    );

    for (const file of uncommitted.files) {
      assert.ok(file.patch?.startsWith(`diff --git a/${file.path} b/${file.path}\n`), `${file.path}: ${file.patch}`);
      assert.equal(file.patch?.match(/^diff --git /gm)?.length, file.status === 'type_changed' ? 2 : 1, file.path);
      assert.equal(file.patchTruncated, false);
    }

    const patchOf = (path: string) => uncommitted.files.find((file) => file.path === path)?.patch ?? '';
    assert.ok(patchOf('b.txt').includes('-b\n+b2\n'));
    assert.ok(patchOf('link.txt').includes('new file mode 120000'));
    assert.ok(patchOf('untracked.txt').includes('+new'));

    // A repository that changes Git's diff prefixes, and a path Git still quotes, keep their patches.
    const quirks = await sandboxRun(
      workspace,
      `cd hello && git config diff.mnemonicPrefix true && git config diff.srcPrefix x/ && printf 'q\\n' > 'say "hi".txt'`,
    );

    assert.equal(quirks.code, 0, quirks.output);
    const prefixed = Changes.parse(await read(`${base}/changes?scope=uncommitted`));
    assert.ok(
      prefixed.files.find((file) => file.path === 'README')?.patch?.startsWith('diff --git a/README b/README\n'),
    );

    for (const file of prefixed.files) assert.ok(file.patch?.startsWith('diff --git '), `${file.path}: ${file.patch}`);
    assert.ok(prefixed.files.find((file) => file.path === 'say "hi".txt')?.patch?.includes('+q'));

    const restored = await sandboxRun(
      workspace,
      `cd hello && git config --unset diff.mnemonicPrefix && git config --unset diff.srcPrefix && rm 'say "hi".txt'`,
    );

    assert.equal(restored.code, 0, restored.output);

    const refs = GitRefs.parse(await read(`${base}/changes/refs`));
    assert.deepEqual(refs.head.branch, 'feature');
    assert.equal(refs.defaultBase, 'origin/main');
    assert.deepEqual(refs.commits[0]?.subject, 'Add a');
    assert.ok(refs.refs.some((ref) => ref.name === 'main' && !ref.remote));
    assert.ok(refs.refs.some((ref) => ref.name === 'origin/main' && ref.remote));
    assert.ok(!refs.refs.some((ref) => ref.name.endsWith('/HEAD')));

    const sha = refs.commits[0]?.sha ?? '';
    const commit = Changes.parse(await read(`${base}/changes?scope=commit&commit=${sha}`));
    assert.equal(commit.head, sha);
    assert.equal(commit.base?.sha, refs.commits[1]?.sha);
    assert.deepEqual(
      commit.files.map((file) => [file.path, file.added]),
      [
        ['a.txt', 2],
        ['b.txt', 1],
        ['link.txt', 1],
      ],
    );

    assert.equal(await refused(`${base}/changes?base=nope`, 404), 'ref_not_found');
    assert.equal(await refused(`${base}/changes?scope=commit&commit=c0ffee5`, 404), 'ref_not_found');
    assert.equal(await refused(`${base}/changes?repo=other`, 404), 'repo_not_found');
    assert.equal(await refused(`${base}/changes?scope=turn`, 400), 'invalid_request');

    // None of it wrote the checkout: the untracked files are still untracked, not added.
    const status = await sandboxRun(workspace, 'cd hello && git status --porcelain');
    assert.deepEqual(status.output.split('\n').filter(Boolean).toSorted(), [
      ' M README',
      ' M b.txt',
      ' T link.txt',
      '?? blob.bin',
      '?? untracked.txt',
    ]);

    // Past 5000 untracked files the answer says it left some out, and the cheap call stays cheap.
    const many = await sandboxRun(workspace, 'mkdir hello/many && cd hello/many && seq 5001 | xargs touch');
    assert.equal(many.code, 0, many.output);
    const crowded = Changes.parse(await read(`${base}/changes?patches=false`));
    assert.equal(crowded.truncated, true);
    assert.equal(crowded.files.length, 1000);
    assert.ok(crowded.totals.files > 1000);

    assert.equal(await refused(`${base}/files/search?query=%00`, 400), 'invalid_request');

    // Past 2 MB of patches, the file the cut lands in is marked and every later file's patch is left out.
    const big = await sandboxRun(
      workspace,
      'cd hello && rm -rf many && yes line | head -c 1500000 > big1.txt && yes line | head -c 1500000 > big2.txt',
    );

    assert.equal(big.code, 0, big.output);
    const cut = Changes.parse(await read(`${base}/changes?scope=uncommitted`));
    assert.equal(cut.truncated, true);

    const after = (path: string) => cut.files.find((file) => file.path === path);
    assert.ok(after('big1.txt')?.patch);
    assert.equal(after('big1.txt')?.patchTruncated, false);
    assert.equal(after('big2.txt')?.patchTruncated, true);
    assert.ok(after('big2.txt')?.patch?.startsWith('diff --git a/big2.txt b/big2.txt\n'));
    assert.equal(after('untracked.txt')?.patch, null);
    assert.equal(cut.files.filter((file) => file.patchTruncated).length, 1);

    // An unknown session is 404 before its query is looked at.
    const unknown = `/v1/sessions/${crypto.randomUUID()}`;
    assert.equal(await refused(`${unknown}/files/search?query=`, 404), 'session_not_found');

    // A read wakes a sleeping sandbox; sandbox-wake.test.ts covers the cap and the deadline.
    assert.equal((await double(workspace, '/stop', { method: 'POST', body: '{}' })).status, 200);
    assert.equal(GitRefs.parse(await read(`${base}/changes/refs`)).head.branch, 'feature');
    assert.equal(DockerWorkspaceInfo.parse(await (await double(workspace, '')).json()).state, 'running');
  } finally {
    if (workspace) await double(workspace, '', { method: 'DELETE' });
    await server.close();
  }
});
