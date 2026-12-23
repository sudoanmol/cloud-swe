import { Session, SESSION_PREVIEW_LIMIT } from '@cloud-swe/protocol';
import { Repo } from '@cloud-swe/protocol/git';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type { z } from 'zod';

import { backgroundProjection } from '../commands/background.ts';
import { commandRunState } from '../commands/interrupt.ts';
import { openCommands } from '../commands/records.ts';
import type { SessionStore, StoredRepo } from '../core/session-store.ts';
import type { ToolHost } from '../core/tool-host.ts';
import { secretRequests } from '../environments/secret-requests.ts';
import { cutText } from '../lib/text.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
import { questionProjection } from '../tools/questions.ts';
import { readTodos } from '../tools/todo.ts';
import { compactionState } from './compaction.ts';
import { messageState } from './messages.ts';
import { newestMessageTimes } from './notice.ts';
import { effortOf, sessionUsage } from './pi-models.ts';
import { copyMessages, newestMessage } from './search.ts';

const repoView = ({ url, path, base }: StoredRepo): Repo => Repo.parse({ url, path, base });

/**
 * What the full view and the list row both show, read in one place so the two cannot disagree: the run, the requests
 * waiting on the user and the time of the last activity.
 */
async function sessionCore(host: ToolHost) {
  const { store, harness } = host;
  const saved = store.requireSession();
  const active = saved.runtime.conversationId;
  const conversation = await harness.requireConversation(active);

  // The transcript already stamps every message, so activity needs no write of its own.
  const stamps = await newestMessageTimes(conversation);

  // Going back counts as activity too, though it leaves an older message as the newest.
  const rewoundAt = Date.parse(saved.runtime.rewoundAt ?? saved.createdAt);
  const updatedAt = new Date(Math.max(Date.parse(saved.createdAt), rewoundAt, ...stamps)).toISOString();

  const native = await messageState(host, active);
  // A command the sandbox can't account for blocks every conversation, since they share the sandbox.
  const remote = await commandRunState(host);

  return {
    saved,
    conversation,
    pending: native.pending,
    shown: {
      questions: questionProjection(store),
      secretRequests: secretRequests.visible(store),
      updatedAt,
      run: remote ?? native.run,
    },
  };
}

/** Reads the database and Pi only, so it is safe under the admission lock: `workspace` is looked up before. */
export async function sessionProjection(host: ToolHost, workspace: WorkspaceState): Promise<Session> {
  const { saved, conversation, pending, shown } = await sessionCore(host);
  const agent = await conversation.agent(BG);

  if (!agent.model) throw new Error('Missing Pi binding');

  return Session.parse({
    id: saved.id,
    title: saved.title,
    activeConversationId: saved.runtime.conversationId,
    workspace: { id: saved.workspace.id, state: workspace },
    environment: saved.environment,
    archivedAt: saved.archivedAt,
    createdAt: saved.createdAt,
    ...shown,
    ...(await compactionState(conversation)),
    repos: host.store.repos().map(repoView),
    todos: await readTodos(await host.harness.pi(), conversation.id),
    backgroundCommands: backgroundProjection(host.store),
    usage: await sessionUsage(host.harness),
    model: { provider: agent.model.provider, id: agent.model.modelId, effort: effortOf(agent.thinkingLevel) },
    pending,
  } satisfies z.input<typeof Session>);
}

/** Brings the session's list row and its searchable messages up to date. Repeating it changes nothing. */
export async function saveActivity(host: ToolHost): Promise<void> {
  const { store, harness } = host;
  await copyMessages(store, harness);
  const { questions, secretRequests, run, updatedAt } = (await sessionCore(host)).shown;
  const openRequests = [...questions, ...secretRequests].filter(({ state }) => state === 'pending').length;

  const newest = newestMessage(store);
  const preview = newest === undefined ? null : cutText(newest, SESSION_PREVIEW_LIMIT);

  store.saveActivity({ preview, run, openRequests, updatedAt });
}

/** The open remote commands that runs of this conversation started. */
export const conversationCommands = (store: SessionStore, conversationId: string) =>
  openCommands(store).filter(
    ({ messageOperationId }) => store.message(messageOperationId)?.receipt.conversationId === conversationId,
  );
