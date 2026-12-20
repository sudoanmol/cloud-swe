/**
 * Path: server/src/sessions/projection.ts
 * Used by: server/src/sessions/{summary,thread}.ts.
 * Purpose: The public Session a Thread shows: its stored record, with run, pending, compaction and todos read from its active conversation; the smaller read its list row is made from; and the remote commands a conversation's runs own.
 */

import type { Session, SessionSummarySource } from '@cloud-swe/protocol';
import { repoView, sessionView } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';

import { catalogStub } from '../env.ts';
import { readRepos } from '../git/repos.ts';
import { backgroundProjection } from '../sandbox/background.ts';
import { commandRunState } from '../sandbox/command-lifecycle.ts';
import { commandOperations } from '../sandbox/command-records.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { readMessage, requireSession } from '../thread-store.ts';
import { questionProjection } from '../tools/questions.ts';
import { secretRequestProjection } from '../tools/secret-requests.ts';
import { readTodos } from '../tools/todo.ts';
import { compactionState } from './compaction.ts';
import { messageState } from './messages.ts';
import { effortOf, sessionUsage } from './models.ts';
import { newestMessageTimes } from './notice.ts';
import { requireConversation } from './pi.ts';

/**
 * What the full view and the list row both show, read in one place so the two cannot disagree: the stored record, the
 * run, the requests waiting on the user and the time of the last activity.
 */
async function sessionCore(host: ToolHost) {
  const saved = await requireSession(host.storage);
  const active = saved.runtime.conversationId;
  const conversation = await requireConversation(host.harness, active);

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
      questions: await questionProjection(host.storage),
      secretRequests: await secretRequestProjection(host.storage),
      updatedAt,
      run: remote ?? native.run,
    },
  };
}

/** The one thing the session projection needs from outside the Thread, resolved before any admission gate. */
export async function workspaceState(host: Pick<ToolHost, 'env' | 'storage'>): Promise<Session['workspace']['state']> {
  const saved = await requireSession(host.storage);

  return catalogStub(host.env)
    .workspaceState(saved.id, saved.workspace.id)
    .catch((): Session['workspace']['state'] => 'unreachable');
}

/** Local storage and Pi reads only, so it is safe inside the admission gate. */
export async function sessionProjection(host: ToolHost, workspace: Session['workspace']['state']): Promise<Session> {
  const { saved, conversation, pending, shown } = await sessionCore(host);
  const agent = await conversation.agent(BG);

  if (!agent.model) throw new Error('Missing Pi binding');

  return sessionView(saved, {
    ...shown,
    ...(await compactionState(host.harness, saved.runtime.conversationId)),
    workspaceState: workspace,
    repos: (await readRepos(host.storage)).map(repoView),
    todos: await readTodos(await host.harness.pi(), conversation.id),
    backgroundCommands: await backgroundProjection(host.storage),
    usage: await sessionUsage(host.harness),
    model: { provider: agent.model.provider, id: agent.model.modelId, effort: effortOf(agent.thinkingLevel) },
    pending,
  });
}

/** What the session's list row needs, without the todos, background commands, usage, model and compaction of the full view. */
export async function listProjection(host: ToolHost): Promise<SessionSummarySource> {
  const { saved, shown } = await sessionCore(host);

  return {
    ...shown,
    id: saved.id,
    title: saved.title,
    repos: (await readRepos(host.storage)).map(repoView),
    activeConversationId: saved.runtime.conversationId,
    archivedAt: saved.archivedAt,
    createdAt: saved.createdAt,
  };
}

/** The open remote commands that runs of this conversation started. */
export async function conversationCommands(host: ToolHost, conversationId: string) {
  const commands = await commandOperations(host);
  const owners = await Promise.all(commands.map((op) => readMessage(host.storage, op.messageOperationId)));

  return commands.filter((_, index) => owners[index]?.receipt.conversationId === conversationId);
}
