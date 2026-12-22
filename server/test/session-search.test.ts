/**
 * Path: server/test/session-search.test.ts
 * Used by: bun run test.
 * Purpose: Searching every session by title, base repository and messages: which rows match and where, snippets, the order and pages across both lists, and that messages a rewind cut are found no more.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { SEARCH_LIMITS, SearchSessionsResponse } from '@cloud-swe/protocol/search';

import type { Position } from '../src/sessions/list.ts';
import { searchSessions } from '../src/sessions/search.ts';
import { memoryDb } from './fakes.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { model, waitFor } from './rig.ts';
import { writeRow } from './stored-rows.ts';

/** Where `query` matches the only session of a database, or undefined when it doesn't. */
function matchOf(row: Parameters<typeof writeRow>[2], query: string) {
  const db = memoryDb();
  writeRow(db, 1, row);
  const [found] = searchSessions(db, query, undefined, 10).results;
  db.close();

  return found?.match;
}

test('every word must match somewhere, and the field holding the most words is the match', () => {
  const row = {
    title: 'Fix the flaky test',
    repo: 'octo/parser',
    messages: ['Why does it fail on C#?', 'The tokenizer now keeps line numbers', 'Thanks'],
  };

  assert.deepEqual(matchOf(row, 'FLAKY'), { field: 'title' });
  assert.deepEqual(matchOf(row, 'octo'), { field: 'repo' });
  assert.deepEqual(matchOf(row, 'flaky parser'), { field: 'title' }, 'a tie goes to the title');
  assert.deepEqual(matchOf(row, 'parser tokenizer line'), {
    field: 'preview',
    snippet: 'The tokenizer now keeps line numbers',
  });
  assert.equal(matchOf(row, 'flaky missing'), undefined, 'one word found nowhere misses the row');
  assert.equal(matchOf({}, 'anything'), undefined, 'a row with no text matches nothing');

  // Words too short for the index, and characters its query language or LIKE would read as their own.
  assert.deepEqual(matchOf(row, 'c#'), { field: 'preview', snippet: 'Why does it fail on C#?' });
  assert.equal(matchOf(row, '%'), undefined);
  assert.equal(matchOf(row, '"fail" OR'), undefined);
  assert.deepEqual(matchOf({ messages: ['Say "hello there"'] }, '"hello'), {
    field: 'preview',
    snippet: 'Say "hello there"',
  });
});

test('words may be in different messages, and the snippet is of the newest that holds the most', () => {
  const messages = [
    'deploy the staging server',
    'staging is deployed',
    'the deploy of staging is done',
    'more staging',
  ];

  assert.deepEqual(matchOf({ messages }, 'staging deploy'), {
    field: 'preview',
    snippet: 'the deploy of staging is done',
  });
  assert.deepEqual(matchOf({ messages }, 'server done'), {
    field: 'preview',
    snippet: 'the deploy of staging is done',
  });
});

test('a snippet starts near the word, with an ellipsis at each cut, never through an emoji', () => {
  const match = matchOf({ messages: [`${'a'.repeat(80)} needle ${'b'.repeat(90)}`] }, 'needle');
  assert.ok(match?.field === 'preview');
  assert.ok(match.snippet.startsWith('…') && match.snippet.endsWith('…'), match.snippet);
  assert.ok(match.snippet.includes('needle'));
  assert.equal(match.snippet.length, SEARCH_LIMITS.snippet);

  // A cut that would split the emoji's two halves drops the half instead.
  const kept = 'a'.repeat(SEARCH_LIMITS.snippet - 3);
  assert.deepEqual(matchOf({ messages: [`${kept}😀 tail`] }, 'aaa'), { field: 'preview', snippet: `${kept}…` });

  // Lowercasing that changes the length (İ becomes two characters) starts the snippet at the beginning.
  assert.deepEqual(matchOf({ messages: ['İstanbul trip notes'] }, 'notes'), {
    field: 'preview',
    snippet: 'İstanbul trip notes',
  });
});

test('pages run newest first across both lists, ties by ID, and each row appears once', () => {
  const db = memoryDb();
  writeRow(db, 1, { title: 'deploy one' });
  writeRow(db, 3, { title: 'deploy three', archivedAt: '2026-12-04T00:00:00.000Z' });
  writeRow(db, 2, { title: 'deploy two' });
  writeRow(db, 4, { title: 'other' });
  writeRow(db, 5, { title: 'deploy tie', updatedAt: '2026-12-02T00:00:00.000Z' });

  const seen: string[] = [];
  let after: Position | undefined;

  do {
    const page = searchSessions(db, 'deploy', after, 1);
    seen.push(...page.results.map(({ session }) => session.title ?? ''));
    after = page.next;
  } while (after);

  assert.deepEqual(seen, ['deploy three', 'deploy tie', 'deploy two', 'deploy one']);
  assert.equal(searchSessions(db, 'deploy', undefined, 10).next, undefined);
  db.close();
});

test(
  'the route searches every session, archived ones and older messages too, and forgets what a rewind cut',
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();

    const search = async (query: string) => {
      const response = await rig.api(`/v1/sessions/search?${query}`);
      assert.equal(response.status, 200, await response.clone().text());

      return SearchSessionsResponse.parse(await response.json());
    };

    const code = async (query: string) => ApiError.parse(await (await rig.api(`/v1/sessions/search?${query}`)).json());

    try {
      const [a, b, c] = [await rig.create(), await rig.create(), await rig.create()];

      for (const [session, title] of [
        [a, 'Rotate staging keys'],
        [b, 'Parser cleanup'],
        [c, 'Release notes'],
      ] as const) {
        const renamed = await rig.api(`/v1/sessions/${session.id}`, { title }, 'PATCH');
        assert.equal(renamed.status, 200, await renamed.clone().text());
      }

      rig.setAnswer(() => modelAnswer(model.id, [], { text: 'Rotated the signing key for staging' }));
      await rig.accepted(await rig.send(b.id, 'Check the key rotation too'));

      const previewed = await waitFor(async () => {
        const found = await search('query=signing');

        return found.results.length === 1 ? found : undefined;
      });

      assert.equal(previewed.results[0]?.session.id, b.id);
      assert.deepEqual(previewed.results[0]?.match, {
        field: 'preview',
        snippet: 'Rotated the signing key for staging',
      });

      const archived = await rig.api(`/v1/sessions/${a.id}/archive`, {}, 'POST');
      assert.equal(archived.status, 200, await archived.clone().text());

      const staging = await waitFor(async () => {
        const found = await search('query=STAGING');

        return found.results.some(({ session }) => session.archivedAt !== null) ? found : undefined;
      });

      assert.deepEqual(
        staging.results.map(({ session, match }) => [session.id, match.field, session.archivedAt !== null]),
        [
          [b.id, 'preview', false],
          [a.id, 'title', true],
        ],
      );

      // Paging walks each match once.
      const ids: string[] = [];
      let cursor: string | null = null;

      do {
        const page = await search(`query=e&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        ids.push(...page.results.map(({ session }) => session.id));
        cursor = page.nextCursor;
      } while (cursor);

      assert.deepEqual(ids.toSorted(), [a.id, b.id, c.id].toSorted());

      // A message stays found once newer ones follow it, until a rewind cuts it off.
      await rig.settled(b.id);
      rig.setAnswer(undefined);
      await rig.accepted(await rig.send(b.id, 'And the zebra crossing'));
      await rig.settled(b.id);
      const hits = async (query: string) => (await search(query)).results.map(({ session }) => session.id);
      await waitFor(
        () => hits('query=zebra'),
        ([found]) => found === b.id,
      );
      assert.deepEqual(await hits('query=signing'), [b.id]);

      const asked = (await rig.history(b.id)).entries.find(
        (entry) =>
          entry.kind === 'message' &&
          entry.content.some((block) => block.kind === 'text' && block.text.includes('zebra')),
      );

      assert.ok(asked);
      await rig.rewind(b.id, asked.id);
      assert.deepEqual(await hits('query=zebra'), [], 'what a rewind cut is found no more');
      assert.deepEqual(await hits('query=signing'), [b.id]);

      assert.deepEqual((await search('query=nothing+like+this')).results, []);
      assert.equal((await code('query=')).error.code, 'invalid_request');
      assert.equal((await code('query=x&cursor=bm9wZQ')).error.code, 'invalid_cursor');
    } finally {
      await rig.close();
    }
  },
);
