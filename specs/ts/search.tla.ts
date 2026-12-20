/**
 * Path: specs/ts/search.tla.ts
 * Used by: TLA-ts, run by hand (see Models in AGENTS.md).
 * Purpose: Checks the real searchPage() as a client pages through session search, while sessions get new activity between pages.
 */

import { searchPage } from '../../server/src/sessions/search.ts';

type Summary = Parameters<typeof searchPage>[0][number];

/** A list row with only the fields search reads set to anything that matters. */
const summary = (id: string, fields: Pick<Summary, 'title' | 'preview' | 'baseRepo' | 'updatedAt'>): Summary => ({
  // SAFETY: a fixed, well-formed UUID; the brands only mark values that were parsed.
  id: id as Summary['id'],
  // SAFETY: as above, for a fixed conversation ID that search never reads.
  activeConversationId: 'c1' as Summary['activeConversationId'],
  run: { kind: 'idle' },
  openRequests: 0,
  archivedAt: null,
  createdAt: fields.updatedAt,
  ...fields,
});

// Three rows that match "fix" (two share an updatedAt, to exercise the ID tie-break) and one that doesn't.
const T1 = '2026-12-18T10:00:00.000Z';
const T2 = '2026-12-18T11:00:00.000Z';
const LATER = '2026-12-18T12:00:00.000Z';

let rows: Summary[] = [
  summary('00000000-0000-4000-8000-00000000000a', { title: 'Fix login', preview: null, baseRepo: null, updatedAt: T2 }),
  summary('00000000-0000-4000-8000-00000000000b', {
    title: null,
    preview: 'please fix it',
    baseRepo: null,
    updatedAt: T1,
  }),
  summary('00000000-0000-4000-8000-00000000000c', {
    title: 'Docs',
    preview: null,
    baseRepo: { url: 'https://github.com/o/fixtures', name: 'o/fixtures' },
    updatedAt: T1,
  }),
  summary('00000000-0000-4000-8000-00000000000d', { title: 'Other', preview: null, baseRepo: null, updatedAt: T2 }),
];

const matching = [
  '00000000-0000-4000-8000-00000000000a',
  '00000000-0000-4000-8000-00000000000b',
  '00000000-0000-4000-8000-00000000000c',
];

// The client's walk: the cursor it holds ('' before the first page, 'end' after the last), what it has shown, and
// which sessions got new activity while it paged.
let cursor = '';
let shown: string[] = [];
let touched: string[] = [];

export const nextPage = (limit: 1 | 2) => {
  if (cursor === 'end') return;
  const page = searchPage(rows, 'fix', cursor === '' ? undefined : cursor, limit);

  shown = [...shown, ...page.results.map((result) => result.session.id)];
  cursor = page.next ?? 'end';
};

/** A session gets a new message between two pages, which moves it to the top of the order. */
export const activity = (index: 0 | 1 | 2) => {
  const row = rows[index];

  if (cursor === '' || cursor === 'end' || row === undefined || touched.includes(row.id)) return;
  rows = rows.map((each) => (each.id === row.id ? { ...each, updatedAt: LATER } : each));
  touched = [...touched, row.id];
};

/** No session shows twice in one walk. */
export const noRepeats = () => new Set(shown).size === shown.length;

/** Only matching sessions show. */
export const onlyMatches = () => shown.every((id) => matching.includes(id));

/** A finished walk showed every matching session that had no new activity during it. */
export const quietRowsAllShown = () =>
  cursor !== 'end' || matching.every((id) => touched.includes(id) || shown.includes(id));

/**
 * A finished walk showed every matching session, including ones that got new activity while it paged. Fails by design:
 * a known limit, kept as a record (Decisions, 2026-12-19).
 */
export const everyMatchShown = () => cursor !== 'end' || matching.every((id) => shown.includes(id));
