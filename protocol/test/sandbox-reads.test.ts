/**
 * Path: protocol/test/sandbox-reads.test.ts
 * Used by: pnpm test.
 * Purpose: The model and effort a client may choose, the session update request, the list row's repository, and the inputs of the file and changes reads. Stored-record upgrades are in server/test/stored-records.test.ts.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ChangesQuery, GitRef } from '../src/changes.ts';
import { FilePathQuery, FileSearchQuery, WorkspacePath } from '../src/files.ts';
import { Repo } from '../src/git.ts';
import {
  CreateSessionRequest,
  MODEL_IDS,
  SessionId,
  sessionSummary,
  ThinkingEffort,
  Timestamp,
  UpdateSessionRequest,
} from '../src/index.ts';

const id = crypto.randomUUID();
const now = new Date().toISOString();

test('a client picks one of the three models and an effort from low to max', () => {
  assert.deepEqual(MODEL_IDS, ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(ThinkingEffort.options, ['low', 'medium', 'high', 'xhigh', 'max']);

  for (const modelId of MODEL_IDS) {
    const model = { provider: 'anthropic', id: modelId, effort: 'xhigh' };
    assert.ok(CreateSessionRequest.safeParse({ operationId: id, model }).success);
  }

  for (const model of [
    { provider: 'anthropic', id: 'claude-sonnet-5' },
    { provider: 'openai', id: 'claude-sonnet-5-5' },
    { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'off' },
    { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'minimal' },
  ]) {
    assert.equal(CreateSessionRequest.safeParse({ operationId: id, model }).success, false, JSON.stringify(model));
  }
});

test('an update changes the title, the model, or both, and is never empty', () => {
  const model = { provider: 'anthropic', id: 'claude-opus-5-5', effort: 'max' } as const;
  assert.deepEqual(UpdateSessionRequest.parse({ model }), { model });
  assert.deepEqual(UpdateSessionRequest.parse({ title: 'Login', model }), { title: 'Login', model });
  // Without an effort the session keeps its own.
  assert.ok(UpdateSessionRequest.safeParse({ model: { provider: 'anthropic', id: 'claude-haiku-5-5' } }).success);
  assert.equal(UpdateSessionRequest.safeParse({}).success, false);
  assert.equal(UpdateSessionRequest.safeParse({ archived: true }).success, false);
});

test('a list row names the base repository, or null without one', () => {
  const source = {
    id: SessionId.parse(id),
    title: null,
    activeConversationId: '1',
    run: { kind: 'idle' as const },
    questions: [],
    secretRequests: [],
    archivedAt: null,
    createdAt: Timestamp.parse(now),
    updatedAt: Timestamp.parse(now),
  };

  assert.equal(sessionSummary({ ...source, repos: [] }, null).baseRepo, null);

  const repos = Repo.array().parse([
    { url: 'https://github.com/octo/tools', path: 'tools', base: false },
    { url: 'https://github.com/octo/hello', path: 'hello', base: true },
  ]);

  assert.deepEqual(sessionSummary({ ...source, repos }, null).baseRepo, {
    url: 'https://github.com/octo/hello',
    name: 'octo/hello',
  });

  const other = Repo.array().parse([{ url: 'https://gitlab.com/group/repo', path: 'repo', base: true }]);
  assert.equal(sessionSummary({ ...source, repos: other }, null).baseRepo?.name, 'gitlab.com/group/repo');
});

test('a file path stays inside the workspace', () => {
  for (const good of ['', 'hello', 'hello/src/index.ts', '.github/workflows/ci.yml', 'a b/c']) {
    assert.ok(WorkspacePath.safeParse(good).success, good);
  }

  for (const bad of ['/etc/passwd', '..', 'hello/../..', 'hello/./x', 'hello//x', 'hello/', 'a\nb', 'a\0b']) {
    assert.equal(WorkspacePath.safeParse(bad).success, false, JSON.stringify(bad));
  }

  assert.deepEqual(FilePathQuery.parse({}), { path: '' });
  assert.equal(FileSearchQuery.safeParse({ query: '   ' }).success, false);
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
