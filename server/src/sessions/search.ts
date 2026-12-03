/**
 * Path: server/src/sessions/search.ts
 * Used by: server/src/sessions/catalog.ts.
 * Purpose: Searching the account's session list rows by title, base repository name and preview: which rows match, where, and one page of them in list order.
 */

import type { SessionSummary } from '@cloud-swe/protocol';
import { SEARCH_LIMITS, type SearchSessionsResponse, type SessionMatch } from '@cloud-swe/protocol/search';

type Result = SearchSessionsResponse['results'][number];

// How much of the preview a snippet keeps before the word it found.
const LEAD = 30;

/** The query's distinct words, lowercased. */
const words = (query: string) => [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];

/** The stretch of `text` around `at`, cut to the snippet limit with `…` at each cut, never through a surrogate pair. */
function snippet(text: string, at: number): string {
  const start = Math.max(0, at - LEAD);
  const room = SEARCH_LIMITS.snippet - 2;

  const body = text
    .slice(start, start + room)
    .replace(/^[\uDC00-\uDFFF]/, '')
    .replace(/[\uD800-\uDBFF]$/, '');

  return `${start > 0 ? '…' : ''}${body}${start + room < text.length ? '…' : ''}`;
}

/**
 * Where `summary` matches every word, or undefined. The field holding the most words wins, title first on a tie. A
 * preview snippet starts near the first word found in it; when lowercasing changed the text's length, the offsets no
 * longer line up, so it starts at the beginning.
 */
export function matchSession(summary: SessionSummary, query: string): SessionMatch | undefined {
  const terms = words(query);

  const fields = [
    { field: 'title', text: summary.title ?? '' },
    { field: 'repo', text: summary.baseRepo?.name ?? '' },
    { field: 'preview', text: summary.preview ?? '' },
  ] as const;

  const found = fields.map(({ field, text }) => {
    const lower = text.toLowerCase();

    return { field, text, lower, count: terms.filter((term) => lower.includes(term)).length };
  });

  if (!terms.every((term) => found.some(({ lower }) => lower.includes(term)))) return undefined;
  const best = found.reduce((winner, next) => (next.count > winner.count ? next : winner));

  if (best.field !== 'preview') return { field: best.field };
  const term = terms.find((each) => best.lower.includes(each)) ?? '';
  const at = best.lower.length === best.text.length ? best.lower.indexOf(term) : 0;

  return { field: 'preview', snippet: snippet(best.text, at) };
}

/** A row's place in the search order, which is also its page cursor: the main list's order key. */
const searchPosition = (summary: SessionSummary) => `activity:${summary.updatedAt}:${summary.id}`;

/**
 * One page of the rows that match, newest `updatedAt` first, ties by ID. `after` is the position the previous page
 * ended on; `next` is set only when more rows match.
 */
export function searchPage(rows: SessionSummary[], query: string, after: string | undefined, limit: number) {
  const hits = rows
    .flatMap((session): Result[] => {
      const match = matchSession(session, query);

      return match && (after === undefined || searchPosition(session) < after) ? [{ session, match }] : [];
    })
    .toSorted((a, b) => (searchPosition(a.session) < searchPosition(b.session) ? 1 : -1));

  const results = hits.slice(0, limit);
  const last = results.at(-1);

  return { results, next: hits.length > limit && last ? searchPosition(last.session) : undefined };
}
