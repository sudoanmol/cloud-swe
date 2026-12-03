/**
 * Path: server/test/session-search.test.ts
 * Used by: pnpm test.
 * Purpose: Searching every session by title, base repository and preview: which rows match and where, snippets, the order and pages across both lists, and that a search asks no session and never finds a deleted one.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError, SessionSummary } from '@cloud-swe/protocol';
import { SearchSessionsResponse } from '@cloud-swe/protocol/search';
import { z } from 'zod';

import { matchSession, searchPage } from '../src/sessions/search.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { model, waitFor } from './rig.ts';

const row = (id: number, fields: Partial<z.input<typeof SessionSummary>>): SessionSummary =>
  SessionSummary.parse({
    id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    title: null,
    preview: null,
    run: { kind: 'idle' },
    openRequests: 0,
    activeConversationId: '1',
    baseRepo: null,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: `2026-12-0${id}T00:00:00.000Z`,
    ...fields,
  });

test('every word must match somewhere, and the field holding the most words is the match', () => {
  const session = row(1, {
    title: 'Fix the flaky test',
    baseRepo: { url: 'https://github.com/octo/parser', name: 'octo/parser' },
    preview: 'The tokenizer now keeps line numbers',
  });

  assert.deepEqual(matchSession(session, 'FLAKY'), { field: 'title' });
  assert.deepEqual(matchSession(session, 'octo'), { field: 'repo' });
  assert.deepEqual(matchSession(session, 'flaky parser'), { field: 'title' }, 'a tie goes to the title');
  assert.deepEqual(matchSession(session, 'parser tokenizer line'), {
    field: 'preview',
    snippet: 'The tokenizer now keeps line numbers',
  });
  assert.equal(matchSession(session, 'flaky missing'), undefined, 'one word found nowhere misses the row');
  assert.equal(matchSession(row(2, {}), 'anything'), undefined, 'a row with no text matches nothing');
});

test('a preview snippet starts near the word, with an ellipsis at each cut, never through an emoji', () => {
  const long = `${'a'.repeat(80)} needle ${'b'.repeat(90)}`;
  const match = matchSession(row(1, { preview: long }), 'needle');
  assert.ok(match?.field === 'preview');
  assert.ok(match.snippet.startsWith('…') && match.snippet.endsWith('…'), match.snippet);
  assert.ok(match.snippet.includes('needle'));
  assert.equal(match.snippet.length, 120);

  // A cut that would split the emoji's two halves drops the half instead.
  const emoji = `${'a'.repeat(117)}😀 tail`;
  const cut = matchSession(row(1, { preview: emoji }), 'aaa');
  assert.ok(cut?.field === 'preview');
  assert.equal(cut.snippet, `${'a'.repeat(117)}…`);

  // Lowercasing that changes the length (İ becomes two characters) starts the snippet at the beginning.
  assert.deepEqual(matchSession(row(1, { preview: 'İstanbul trip notes' }), 'notes'), {
    field: 'preview',
    snippet: 'İstanbul trip notes',
  });
});

test('pages run newest first across both lists, ties by ID, and each row appears once', () => {
  const rows = [
    row(1, { title: 'deploy one' }),
    row(3, { title: 'deploy three', archivedAt: '2026-12-04T00:00:00.000Z' }),
    row(2, { title: 'deploy two' }),
    row(4, { title: 'other' }),
    { ...row(5, { title: 'deploy tie' }), updatedAt: '2026-12-02T00:00:00.000Z' },
  ];

  const seen: string[] = [];
  let after: string | undefined;

  do {
    const page = searchPage(rows, 'deploy', after, 1);
    seen.push(...page.results.map(({ session }) => session.title ?? ''));
    after = page.next;
  } while (after);

  assert.deepEqual(seen, ['deploy three', 'deploy tie', 'deploy two', 'deploy one']);
  assert.equal(searchPage(rows, 'deploy', undefined, 10).next, undefined);
});

const Tally = z.object({ THREADS: z.number(), CREDENTIALS: z.number() });
const StubCalls = z.object({ worker: Tally, catalog: Tally });

test('the route searches every session, archived ones too, and asks no session', { timeout: 120_000 }, async () => {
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
    assert.deepEqual(previewed.results[0]?.match, { field: 'preview', snippet: 'Rotated the signing key for staging' });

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

    // Paging walks each match once, and searching asks no session.
    const before = StubCalls.parse(await (await fetch(new URL('/test/stub-calls', rig.base()))).json());
    const ids: string[] = [];
    let cursor: string | null = null;

    do {
      const page = await search(`query=e&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      ids.push(...page.results.map(({ session }) => session.id));
      cursor = page.nextCursor;
    } while (cursor);

    assert.deepEqual(ids.toSorted(), [a.id, b.id, c.id].toSorted());
    const after = StubCalls.parse(await (await fetch(new URL('/test/stub-calls', rig.base()))).json());
    assert.equal(after.worker.THREADS, before.worker.THREADS);

    assert.deepEqual((await search('query=nothing+like+this')).results, []);
    assert.equal((await code('query=')).error.code, 'invalid_request');
    assert.equal((await code('query=x&cursor=bm9wZQ')).error.code, 'invalid_cursor');
  } finally {
    await rig.close();
  }
});

test('a deleted session is never found', { timeout: 120_000 }, async () => {
  // Archived sessions are deleted about three seconds after they are archived.
  const rig = await lifecycleRig({ ARCHIVE_RETENTION_DAYS: '0.0000347', SESSION_DELETE_RETRY_SECONDS: '1' });

  const found = async () =>
    SearchSessionsResponse.parse(await (await rig.api('/v1/sessions/search?query=doomed')).json()).results;

  try {
    const session = await rig.create();
    assert.equal((await rig.api(`/v1/sessions/${session.id}`, { title: 'Doomed chat' }, 'PATCH')).status, 200);
    assert.equal((await found()).length, 1);
    assert.equal((await rig.api(`/v1/sessions/${session.id}/archive`, {}, 'POST')).status, 200);
    await waitFor(async () => ((await found()).length === 0 ? true : undefined));
  } finally {
    await rig.close();
  }
});
