import { Session, SESSION_PREVIEW_LIMIT } from '@cloud-swe/protocol';
import type { z } from 'zod';

import { backgroundProjection } from '../commands/background.ts';
import { secretRequests } from '../environments/secret-requests.ts';
import type { StoredActivity } from '../harness/session-store.ts';
import { cutText } from '../lib/text.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
import { questionProjection } from '../tools/questions.ts';
import { readTodos } from '../tools/todo.ts';
import { compactionState, pendingMessages, type RunHost, runState } from './run-state.ts';

/**
 * What the full view and the list row both show, read in one place so the two cannot disagree: the run, the requests
 * waiting on the user and the time of the last activity.
 */
function sessionCore(host: RunHost) {
  const { store, transcript } = host;
  const { createdAt, rewoundAt = createdAt, conversationId } = store.requireSession();
  // What only the model reads is no activity. Going back is, though it leaves an older message as the newest.
  const newest = transcript.newest(conversationId, 'user', 'assistant', 'tool_result')?.createdAt ?? createdAt;
  const times = [createdAt, rewoundAt, newest].map((time) => Date.parse(time));

  return {
    questions: questionProjection(store),
    secretRequests: secretRequests.visible(store),
    updatedAt: new Date(Math.max(...times)).toISOString(),
    run: runState(host, conversationId),
  };
}

/** The session as clients see it. `workspace` is looked up before, since that may ask the sandbox's provider. */
export function sessionProjection(
  host: RunHost & { workspaces: Pick<Workspaces, 'waitOf'> },
  workspace: WorkspaceState,
): Session {
  const { store, transcript } = host;
  const saved = store.requireSession();
  const { conversationId } = saved;
  const { baseUrl } = store.repos();
  const workspaceId = store.place()?.workspaceId ?? saved.workspace.id;
  const wait = workspace === 'waiting' ? host.workspaces.waitOf(workspaceId) : undefined;

  return Session.parse({
    id: saved.id,
    title: saved.title,
    activeConversationId: String(conversationId),
    workspace: { id: workspaceId, state: workspace, ...(wait && { wait }) },
    environment: saved.environment,
    archivedAt: saved.archivedAt,
    createdAt: saved.createdAt,
    ...sessionCore(host),
    ...compactionState(host, conversationId),
    repos: store.checkouts().map(({ url, path }) => ({ url, path, base: url === baseUrl })),
    todos: readTodos(transcript, conversationId),
    backgroundCommands: backgroundProjection(store),
    usage: transcript.usage(),
    model: transcript.requireConversation(conversationId).model,
    pending: pendingMessages(host, conversationId),
  } satisfies z.input<typeof Session>);
}

/** Brings the session's list row up to date, if it isn't. */
export function saveActivity(host: RunHost) {
  const { store, transcript } = host;
  const { questions, secretRequests, run, updatedAt } = sessionCore(host);
  const openRequests = [...questions, ...secretRequests].filter(({ state }) => state === 'pending').length;
  const spoken = transcript.newestSpoken();
  const preview = spoken === undefined ? null : cutText(spoken, SESSION_PREVIEW_LIMIT);
  const activity: StoredActivity = { preview, run, openRequests, updatedAt };

  if (!Bun.deepEquals(activity, store.activity())) store.saveActivity(activity);
}
