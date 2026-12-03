/**
 * Path: protocol/test/model-choice.test.ts
 * Used by: pnpm test.
 * Purpose: The model and effort a client may choose, the session update request, and the list row's repository. Stored-record upgrades are in server/test/stored-records.test.ts.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Repo } from '../src/git.ts';
import {
  CreateSessionRequest,
  MODEL_IDS,
  SessionId,
  sessionSummary,
  Timestamp,
  UpdateSessionRequest,
} from '../src/index.ts';

const id = crypto.randomUUID();
const now = new Date().toISOString();

test('a client picks one of the three models and an effort from low to max', () => {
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
