/**
 * Path: protocol/test/search.test.ts
 * Used by: pnpm test.
 * Purpose: The session search's inputs and answers: a query of a few words, and a match that says where it was found.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SearchSessionsQuery, SessionMatch } from '../src/search.ts';

test('a search query is trimmed, short and pages like the list', () => {
  assert.deepEqual(SearchSessionsQuery.parse({ query: '  token bug ' }), { query: 'token bug', limit: 50 });
  assert.equal(SearchSessionsQuery.parse({ query: 'x', limit: '10', cursor: 'abc' }).limit, 10);

  for (const bad of ['', '   ', 'a\0b', 'x'.repeat(201), Array.from({ length: 11 }, () => 'w').join(' ')]) {
    assert.equal(SearchSessionsQuery.safeParse({ query: bad }).success, false, JSON.stringify(bad));
  }

  assert.equal(SearchSessionsQuery.safeParse({}).success, false);
  assert.equal(SearchSessionsQuery.safeParse({ query: 'x', archived: 'true' }).success, false);
});

test('only a preview match carries a snippet', () => {
  assert.ok(SessionMatch.safeParse({ field: 'title' }).success);
  assert.ok(SessionMatch.safeParse({ field: 'preview', snippet: '…the token…' }).success);
  assert.equal(SessionMatch.safeParse({ field: 'preview' }).success, false);
  assert.equal(SessionMatch.safeParse({ field: 'title', snippet: 'x' }).success, false);
  assert.equal(SessionMatch.safeParse({ field: 'message', snippet: 'x' }).success, false);
});
