/**
 * Path: protocol/src/views.ts
 * Used by: protocol/src/storage.ts.
 * Purpose: Projections of stored records to their public shapes: questions, secret requests, repos, list rows, threads and the session.
 */

import type { z } from 'zod';

import { SecretRequest } from './environments.ts';
import { Repo } from './git.ts';
import { Session, SessionSummary, Thread, ThreadSummary } from './index.ts';
import { Question } from './interaction.ts';
import type {
  StoredQuestion,
  StoredRepo,
  StoredSecretRequest,
  StoredSession,
  StoredSessionSummary,
  StoredThread,
} from './storage.ts';

// Each names the fields it passes, so a stored-only field never reaches a client, and a public schema change fails here
// rather than in storage.

export const questionView = (question: StoredQuestion['question']): Question => Question.parse(question);

export const secretRequestView = (request: StoredSecretRequest['request']): SecretRequest =>
  SecretRequest.parse(request);

export const repoView = ({ url, path, base }: StoredRepo): Repo => Repo.parse({ url, path, base });

export const summaryView = (row: StoredSessionSummary): SessionSummary =>
  SessionSummary.parse({
    id: row.sessionId,
    title: row.title,
    preview: row.preview,
    run: row.run,
    openRequests: row.openRequests,
    activeConversationId: row.activeConversationId,
    activeSubagents: row.activeSubagents,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

// The fields a thread shows straight from its stored record.
const threadFields = (stored: StoredThread) => ({
  id: stored.id,
  kind: stored.kind,
  name: stored.name,
  title: stored.title,
  parentThreadId: stored.parentThreadId,
  activeConversationId: stored.conversationId,
  cwd: stored.cwd,
  worktree: stored.worktree,
  createdAt: stored.createdAt,
});

/** What a thread reads live rather than from its stored record. */
export type ThreadLive = Omit<z.input<typeof Thread>, keyof ReturnType<typeof threadFields> | 'sessionId'>;

export const threadView = (session: StoredSession, stored: StoredThread, live: ThreadLive): Thread =>
  Thread.parse({ ...live, ...threadFields(stored), sessionId: session.id });

/** What a thread's summary reads live. */
export type ThreadSummaryLive = Omit<z.input<typeof ThreadSummary>, keyof ReturnType<typeof threadFields>>;

export const threadSummaryView = (stored: StoredThread, live: ThreadSummaryLive): ThreadSummary =>
  ThreadSummary.parse({ ...live, ...threadFields(stored) });

/** What the public session reads live rather than from its stored record. */
export type SessionLive = Omit<
  z.input<typeof Session>,
  'id' | 'workspace' | 'environment' | 'createdAt' | 'updatedAt'
> & {
  workspaceState: Session['workspace']['state'];
  threads: ThreadSummary[];
};

export function sessionView(stored: StoredSession, { workspaceState, ...live }: SessionLive): Session {
  return Session.parse({
    ...live,
    id: stored.id,
    workspace: { id: stored.workspace.id, state: workspaceState },
    environment: stored.environment,
    createdAt: stored.createdAt,
    updatedAt: live.threads
      .map((thread) => thread.updatedAt)
      .toSorted()
      .at(-1),
  });
}
