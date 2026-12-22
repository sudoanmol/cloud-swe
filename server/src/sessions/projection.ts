/**
 * Path: server/src/sessions/projection.ts
 * Used by: server/src/sessions/{activity,controller}.ts.
 * Purpose: The public Session: its stored record, with run, pending, compaction and todos read from its active conversation; the part its list row shows too; and the remote commands a conversation's runs own.
 */

import type { Session } from '@cloud-swe/protocol';
import { repoView, sessionView } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';

import { backgroundProjection } from '../sandbox/background.ts';
import { commandRunState } from '../sandbox/command-lifecycle.ts';
import { openCommands } from '../sandbox/command-records.ts';
import type { ToolHost } from '../sandbox/host.ts';
import type { SessionStore } from '../session-store.ts';
import { questionProjection } from '../tools/questions.ts';
import { secretRequestProjection } from '../tools/secret-requests.ts';
import { readTodos } from '../tools/todo.ts';
import { compactionState } from './compaction.ts';
import { messageState } from './messages.ts';
import { effortOf, sessionUsage } from './models.ts';
import { newestMessageTimes } from './notice.ts';

/**
 * What the full view and the list row both show, read in one place so the two cannot disagree: the run, the requests
 * waiting on the user and the time of the last activity.
 */
export async function sessionCore(host: ToolHost) {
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
      secretRequests: secretRequestProjection(store),
      updatedAt,
      run: remote ?? native.run,
    },
  };
}

/** Reads the database and Pi only, so it is safe under the admission lock: `workspace` is looked up before. */
export async function sessionProjection(host: ToolHost, workspace: Session['workspace']['state']): Promise<Session> {
  const { saved, conversation, pending, shown } = await sessionCore(host);
  const agent = await conversation.agent(BG);

  if (!agent.model) throw new Error('Missing Pi binding');

  return sessionView(saved, {
    ...shown,
    ...(await compactionState(host.harness, saved.runtime.conversationId)),
    workspaceState: workspace,
    repos: host.store.repos().map(repoView),
    todos: await readTodos(await host.harness.pi(), conversation.id),
    backgroundCommands: backgroundProjection(host.store),
    usage: await sessionUsage(host.harness),
    model: { provider: agent.model.provider, id: agent.model.modelId, effort: effortOf(agent.thinkingLevel) },
    pending,
  });
}

/** The open remote commands that runs of this conversation started. */
export const conversationCommands = (store: SessionStore, conversationId: string) =>
  openCommands(store).filter(
    ({ messageOperationId }) => store.message(messageOperationId)?.receipt.conversationId === conversationId,
  );
