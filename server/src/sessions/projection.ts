import { Session, SESSION_PREVIEW_LIMIT } from '@cloud-swe/protocol';
import type { z } from 'zod';

import { contextLimit } from '../account/models.ts';
import { backgroundProjection } from '../commands/background.ts';
import { secretRequests } from '../environments/secret-requests.ts';
import { contextTokens } from '../harness/context.ts';
import type { Live } from '../harness/live.ts';
import type { StoredActivity } from '../harness/session-store.ts';
import type { Transcript } from '../harness/store.ts';
import { cutText } from '../lib/text.ts';
import type { Workspaces } from '../sandboxes/lifecycle.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
import { questionProjection } from '../tools/questions.ts';
import { pendingMessages, type RunHost, runState } from './run-state.ts';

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

type Size = { tokens: number; compactions: number };

const sizes = new WeakMap<Transcript, Size & { key: string }>();

/** An entry that can't be read any more ends the run that needs it, and doesn't keep anyone from opening the chat. */
function tokensIn(transcript: Transcript, conversation: number, foldedAt: number) {
  try {
    return contextTokens(transcript.context(conversation), foldedAt);
  } catch {
    return 0;
  }
}

/**
 * How full the model's context is. It is read again only after an entry came or old output was folded: while an answer
 * is written the session is shown many times a second, and a long chat takes a while to read.
 */
function contextOf(transcript: Transcript, conversation: number): Size {
  const foldedAt = transcript.foldedAt(conversation);
  const key = [conversation, transcript.newestId(conversation), foldedAt].join(' ');
  let size = sizes.get(transcript);

  if (size?.key !== key) {
    const tokens = tokensIn(transcript, conversation, foldedAt);
    size = { key, tokens, compactions: transcript.compactions(conversation) };
    sizes.set(transcript, size);
  }

  return { tokens: size.tokens, compactions: size.compactions };
}

/** The session as clients see it. `workspace` is looked up before, since that may ask the sandbox's provider. */
export function sessionProjection(
  host: RunHost & { live: Pick<Live, 'isSummarizing'>; workspaces: Pick<Workspaces, 'waitOf' | 'sleepsAt'> },
  workspace: WorkspaceState,
): Session {
  const { store, transcript } = host;
  const saved = store.requireSession();
  const { conversationId } = saved;
  const { baseUrl } = store.repos();
  const { model } = transcript.requireConversation(conversationId);
  const place = store.place();
  const workspaceId = place?.workspaceId ?? saved.workspace.id;
  const wait = workspace === 'waiting' ? host.workspaces.waitOf(workspaceId) : undefined;
  const sleepsAt =
    workspace === 'running' && place ? host.workspaces.sleepsAt(place.sessionId, workspaceId) : undefined;

  return Session.parse({
    id: saved.id,
    title: saved.title,
    activeConversationId: String(conversationId),
    workspace: { id: workspaceId, state: workspace, ...(wait && { wait }), ...(sleepsAt && { sleepsAt }) },
    environment: saved.environment,
    settledAt: saved.settledAt,
    createdAt: saved.createdAt,
    ...sessionCore(host),
    compacting: host.live.isSummarizing,
    repos: store.checkouts().map(({ url, path }) => ({ url, path, base: url === baseUrl })),
    backgroundCommands: backgroundProjection(store),
    usage: transcript.usage(),
    context: { ...contextOf(transcript, conversationId), limit: contextLimit(model) },
    model,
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
