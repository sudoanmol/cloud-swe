/**
 * Path: protocol/test/sandbox-reads.test.ts
 * Used by: bun run test.
 * Purpose: The inputs of the file and changes reads: paths that stay inside the workspace, search queries, and change scopes whose refs can never be read as options.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ChangesQuery, GitRef } from '../src/changes.ts';
import { FilePathQuery, FileSearchQuery, WorkspacePath } from '../src/files.ts';

test('a file path stays inside the workspace', () => {
  for (const good of ['', 'hello', 'hello/src/index.ts', '.github/workflows/ci.yml', 'a b/c']) {
    assert.ok(WorkspacePath.safeParse(good).success, good);
  }

  for (const bad of ['/etc/passwd', '..', 'hello/../..', 'hello/./x', 'hello//x', 'hello/', 'a\nb', 'a\0b']) {
    assert.equal(WorkspacePath.safeParse(bad).success, false, JSON.stringify(bad));
  }

  assert.deepEqual(FilePathQuery.parse({}), { path: '' });
  assert.equal(FileSearchQuery.safeParse({ query: '   ' }).success, false);
  assert.equal(FileSearchQuery.safeParse({ query: 'a\0b' }).success, false);
});

test('a changes read names its scope, and a ref or commit can never be read as an option', () => {
  assert.deepEqual(ChangesQuery.parse({}), { scope: 'branch', patches: true });
  assert.deepEqual(ChangesQuery.parse({ patches: 'false', base: 'main' }), {
    scope: 'branch',
    base: 'main',
    patches: false,
  });
  assert.ok(ChangesQuery.safeParse({ scope: 'commit', commit: 'c0ffee5' }).success);
  assert.ok(ChangesQuery.safeParse({ scope: 'uncommitted' }).success);

  for (const bad of [
    { scope: 'commit' },
    { scope: 'uncommitted', commit: 'c0ffee5' },
    { scope: 'uncommitted', base: 'main' },
    { scope: 'turn' },
    { repo: '../x' },
  ]) {
    assert.equal(ChangesQuery.safeParse(bad).success, false, JSON.stringify(bad));
  }

  for (const ref of ['main', 'origin/main', 'v1.2.0', 'cloud-swe/fix-login-0b9a5c1e', 'c0ffee5']) {
    assert.ok(GitRef.safeParse(ref).success, ref);
  }

  for (const ref of ['-p', '--output=/tmp/x', 'main..dev', 'a b', 'main;rm', 'origin/', 'HEAD~1', 'main^']) {
    assert.equal(GitRef.safeParse(ref).success, false, ref);
  }
});
