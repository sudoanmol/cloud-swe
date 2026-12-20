/**
 * Path: protocol/test/account.test.ts
 * Used by: bun run test.
 * Purpose: The account answer: a numeric GitHub ID, an avatar URL and nothing else, such as an email.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Account } from '../src/account.ts';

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
