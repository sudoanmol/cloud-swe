/**
 * Path: protocol/src/search.ts
 * Used by: the @cloud-swe/protocol/search package export.
 * Purpose: Searching every session of the account by its title, repository and messages: the query, what each result matched, and the page of results.
 */

import { z } from 'zod';

import { PageQuery, SessionSummary } from './index.ts';
import { Cursor } from './primitives.ts';

export const SEARCH_LIMITS = {
  // A query holds at most this many characters, and at most `terms` words.
  query: 200,
  terms: 10,
  // A snippet holds at most this many characters, ellipses included.
  snippet: 120,
} as const;

/**
 * GET /v1/sessions/search: every session of the account, archived ones included, whose title, base repository name or
 * messages hold each word of `query`, ignoring case. A word can match in any of the three, and in any message the user
 * or the agent wrote in the active conversation. Pages as GET /v1/sessions does.
 */
export const SearchSessionsQuery = PageQuery.extend({
  query: z
    .string()
    .trim()
    .min(1)
    .max(SEARCH_LIMITS.query)
    .refine((query) => !query.includes('\0'), 'Query must not hold a NUL')
    .refine((query) => query.split(/\s+/).length <= SEARCH_LIMITS.terms, 'Query has too many words'),
});

/**
 * Where a result matched, the first of title, repository and messages that holds the most of the query's words. The
 * title and repository are on the row itself; a match in the messages (`preview`) carries the stretch of a message around
 * the first word found, with `…` where it was cut: of the newest message that holds the most of the words.
 */
export const SessionMatch = z.discriminatedUnion('field', [
  z.strictObject({ field: z.literal('title') }),
  z.strictObject({ field: z.literal('repo') }),
  z.strictObject({ field: z.literal('preview'), snippet: z.string().min(1).max(SEARCH_LIMITS.snippet) }),
]);

// Newest `updatedAt` first, ties by ID, archived sessions mixed in (each row's `archivedAt` marks it). A cursor is opaque.
export const SearchSessionsResponse = z.strictObject({
  results: z.array(z.strictObject({ session: SessionSummary, match: SessionMatch })).max(100),
  nextCursor: Cursor.nullable(),
});

export type SearchSessionsQuery = z.infer<typeof SearchSessionsQuery>;

export type SessionMatch = z.infer<typeof SessionMatch>;

export type SearchSessionsResponse = z.infer<typeof SearchSessionsResponse>;
