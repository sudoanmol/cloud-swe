/**
 * Path: protocol/test/account.test.ts
 * Used by: pnpm test.
 * Purpose: The account and repository list answers: a numeric GitHub ID, a canonical repository URL and an optional push time.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Account, Repository } from '../src/account.ts';

const github = {
  id: '42',
  login: 'octo',
  name: 'Octo Cat',
  avatarUrl: 'https://avatars.githubusercontent.com/u/42?v=4',
};

test('an account names a numeric GitHub ID and an avatar URL', () => {
  assert.ok(Account.safeParse({ github }).success);

  for (const bad of [{ id: 'octo' }, { id: '' }, { avatarUrl: 'not a url' }, { name: '' }]) {
    assert.equal(Account.safeParse({ github: { ...github, ...bad } }).success, false, JSON.stringify(bad));
  }

  assert.equal(Account.safeParse({ github: { ...github, email: 'x@example.com' } }).success, false);
});

test('a repository URL is canonical, so it can start a session as it is', () => {
  const repository = { name: 'octo/app', private: false, defaultBranch: 'main', pushedAt: null };

  assert.equal(
    Repository.parse({ ...repository, url: 'https://github.com/Octo/App' }).url,
    'https://github.com/octo/app',
  );
  assert.equal(Repository.safeParse({ ...repository, url: 'git@github.com:octo/app.git' }).success, false);
  assert.ok(
    Repository.safeParse({ ...repository, url: 'https://github.com/octo/app', pushedAt: '2026-12-12T08:00:00Z' })
      .success,
  );
  assert.equal(
    Repository.safeParse({ ...repository, url: 'https://github.com/octo/app', pushedAt: 'yesterday' }).success,
    false,
  );
});
