/**
 * Path: server/src/sessions/projection.ts
 * Used by: server/src/sessions/{conversations,subagent-host,summary,thread}.ts.
 * Purpose: The public Session and Thread a Session DO shows: its stored record, with each thread's run, pending, compaction and todos read from its active conversation; the smaller read its list row is made from; and the remote commands a conversation's runs own.
 */

import type { Session, SessionSummarySource, Thread } from '@cloud-swe/protocol';
import {
  repoView,
  type StoredSession,
  type StoredThread,
  sessionView,
  threadSummaryView,
  threadView,
} from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';

import { readRepos } from '../git/repos.ts';
import { backgroundProjection } from '../sandbox/background.ts';
import { commandRunState } from '../sandbox/command-lifecycle.ts';
import { commandOperations } from '../sandbox/command-records.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { readMessage, requireSession, threadById } from '../thread-store.ts';
import { questionProjection } from '../tools/questions.ts';
import { secretRequestProjection } from '../tools/secret-requests.ts';
import { readTodos, todoConversation } from '../tools/todo.ts';
import { compactionState } from './compaction.ts';
import { messageState } from './messages.ts';
import { sessionUsage, threadUsage } from './models.ts';
import { requireConversation } from './pi.ts';

/**
 * What a thread's full view and its summary both show, read in one place so the two cannot disagree: its run, model,
 * the requests waiting on the user and the time of its last activity. A command of the thread whose outcome is unknown
 * overrides its run.
 */
async function threadCore(host: ToolHost, stored: StoredThread) {
  const remote = await commandRunState(host, stored.conversationId);
  const conversation = await requireConversation(host.harness, stored.conversationId);

  // The transcript already stamps every message, so activity needs no write of its own.
  const recent = await conversation.entries({ order: 'descending' }, 8, undefined, BG);
  const stamps = recent.items.flatMap((entry) => (entry.model ?? []).map(({ timestamp }) => timestamp));
  // Going back counts as activity too, though it leaves an older message as the newest.
  const rewoundAt = Date.parse(stored.rewoundAt ?? stored.createdAt);
  const updatedAt = new Date(Math.max(Date.parse(stored.createdAt), rewoundAt, ...stamps)).toISOString();

  const native = await messageState(host, stored.conversationId);
  const { model } = await conversation.agent(BG);

  if (!model) throw new Error('Missing Pi binding');

  // Only the primary thread asks the user anything.
  const primary = stored.kind === 'primary';
  const questions = primary ? await questionProjection(host.storage) : [];
  const secretRequests = primary ? await secretRequestProjection(host.storage) : [];
  const requests = [...questions, ...secretRequests];

  return {
    pending: native.pending,
    questions,
    secretRequests,
    summary: {
      run: remote ?? native.run,
      model: { provider: model.provider, id: model.modelId },
      updatedAt,
      openRequests: requests.filter((request) => request.state === 'pending').length,
    },
  };
}

/** Every thread's summary, primary first, then subagents oldest first, as the stored session keeps them. */
async function threadSummaries(host: ToolHost, saved: StoredSession) {
  return Promise.all(
    saved.threads.map(async (stored) => threadSummaryView(stored, (await threadCore(host, stored)).summary)),
  );
}

/** Local storage and Pi reads only, so it is safe inside the admission gate. */
export async function sessionProjection(host: ToolHost, workspace: Session['workspace']['state']): Promise<Session> {
  const saved = await requireSession(host.storage);

  return sessionView(saved, {
    workspaceState: workspace,
    repos: (await readRepos(host.storage)).map(repoView),
    backgroundCommands: await backgroundProjection(host.storage, saved),
    usage: await sessionUsage(host.harness),
    threads: await threadSummaries(host, saved),
  });
}

/** The Pi conversation whose todo list the thread shows: a subagent shows its parent's. */
async function todoList(host: ToolHost, saved: StoredSession, stored: StoredThread) {
  return (await requireConversation(host.harness, todoConversation(saved, stored.conversationId))).id;
}

/** One thread in full, or undefined for an ID the session has no thread by. Local storage and Pi reads only. */
export async function threadProjection(host: ToolHost, threadId: string): Promise<Thread | undefined> {
  const saved = await requireSession(host.storage);
  const stored = threadById(saved, threadId);

  if (!stored) return undefined;
  const { pending, questions, secretRequests, summary } = await threadCore(host, stored);

  const { openRequests: _openRequests, ...shown } = summary;

  return threadView(saved, stored, {
    ...shown,
    ...(await compactionState(host.harness, stored.conversationId)),
    pending,
    questions,
    secretRequests,
    todos: await readTodos(await host.harness.pi(), await todoList(host, saved, stored)),
    usage: await threadUsage(host.harness, saved, stored),
  });
}

/** What the session's list row needs: each thread's summary, without the repos, background commands and usage. */
export async function listProjection(host: ToolHost): Promise<SessionSummarySource> {
  const saved = await requireSession(host.storage);
  const threads = await threadSummaries(host, saved);

  return {
    id: saved.id,
    threads,
    createdAt: saved.createdAt,
    updatedAt:
      threads
        .map((thread) => thread.updatedAt)
        .toSorted()
        .at(-1) ?? saved.createdAt,
  };
}

/** The open remote commands that runs of this conversation started. */
export async function conversationCommands(host: ToolHost, conversationId: string) {
  const commands = await commandOperations(host);
  const owners = await Promise.all(commands.map((op) => readMessage(host.storage, op.messageOperationId)));

  return commands.filter((_, index) => owners[index]?.receipt.conversationId === conversationId);
}
