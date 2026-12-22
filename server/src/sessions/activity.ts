/**
 * Path: server/src/sessions/activity.ts
 * Used by: server/src/sessions/controller.ts.
 * Purpose: Copies what the chat list and search show of a session from Pi into the main database, so neither has to open the session, and says which Pi commits can change it.
 */

import { SESSION_PREVIEW_LIMIT } from '@cloud-swe/protocol';
import type { CommitPublication } from '@earendil-works/pi-durable';

import type { ToolHost } from '../sandbox/host.ts';
import { sessionCore } from './projection.ts';
import { copyMessages, newestMessage } from './search.ts';

/** The start of the newest message, cut by UTF-16 units, as the limit counts, without leaving half a surrogate pair. */
const preview = (text: string | undefined) =>
  text?.slice(0, SESSION_PREVIEW_LIMIT).replace(/[\uD800-\uDBFF]$/, '') ?? null;

/** Brings the session's list row and its searchable messages up to date. Repeating it changes nothing. */
export async function saveActivity(host: ToolHost): Promise<void> {
  const { store, harness } = host;
  await copyMessages(store, harness);
  const { questions, secretRequests, run, updatedAt } = (await sessionCore(host)).shown;
  const openRequests = [...questions, ...secretRequests].filter(({ state }) => state === 'pending').length;

  store.saveActivity({ preview: preview(newestMessage(store)), run, openRequests, updatedAt });
}

/**
 * Whether a Pi commit can change the row: one that writes an entry, submission, task or conversation. Commits of
 * documents alone, such as streamed text or tool output, cannot, and they come many times a second.
 */
export const movesActivity = ({ changes }: CommitPublication) =>
  changes.some(({ type }) => type !== 'document' && type !== 'document.copy');
