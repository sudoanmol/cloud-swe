/**
 * Path: protocol/test/search.test.ts
 * Used by: bun run test.
 * Purpose: Validation rules for session search queries (trimming, NUL rejection and term cap).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SearchSessionsQuery } from '../src/search.ts';

test('a search query is trimmed, bounded and caps its term count', () => {
  assert.deepEqual(SearchSessionsQuery.parse({ query: '  token bug ' }), { query: 'token bug', limit: 50 });

  for (const bad of ['', '   ', 'a\0b', 'x'.repeat(201), Array.from({ length: 11 }, () => 'w').join(' ')]) {
    assert.equal(SearchSessionsQuery.safeParse({ query: bad }).success, false, JSON.stringify(bad));
  }

  assert.equal(SearchSessionsQuery.safeParse({}).success, false);
  assert.equal(SearchSessionsQuery.safeParse({ query: 'x', archived: 'true' }).success, false);
});
