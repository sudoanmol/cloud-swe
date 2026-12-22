/**
 * Path: server/src/sessions/setup.ts
 * Used by: server/src/sessions/controller.ts.
 * Purpose: A session's own settings: its first state when it is created, and a later change of its model or effort.
 */

import type { ModelChoice } from '@cloud-swe/protocol';
import type { SessionCreation } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';

import { initialRepos, startInitialClone } from '../git/clone.ts';
import { nearestEffort } from '../models.ts';
import { FIRST_CONVERSATION } from '../pi-harness.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { configureModel, effortOf } from './models.ts';

/** Writes a new session: its model on Pi's first conversation, then its row with the repository, in one write. */
export async function setUpSession(host: ToolHost, creation: SessionCreation): Promise<void> {
  // Pi makes its first conversation only when asked, and keeps it when a crash loses what came after.
  await configureModel(await host.harness.root(), creation.model);
  const { repo, environment } = creation.request;

  host.store.createSession(
    {
      id: creation.sessionId,
      runtime: { conversationId: FIRST_CONVERSATION },
      model: creation.model,
      workspace: { id: creation.workspaceId },
      environment: environment ?? null,
      title: null,
      titleFrom: null,
      archivedAt: null,
      createdAt: creation.createdAt,
    },
    initialRepos(repo),
  );

  if (repo) await startInitialClone(host, repo);
}

/**
 * Points the active conversation at another model or effort. Pi reads both before every model request, so a run in
 * progress continues with them; a fork and a rewind's new conversation copy them. A left-out effort keeps the current
 * one, or the nearest the model takes.
 */
export async function changeModel({ store, harness }: ToolHost, choice: ModelChoice): Promise<void> {
  const conversation = await harness.requireConversation(store.requireSession().runtime.conversationId);
  const effort = choice.effort ?? nearestEffort(choice, effortOf((await conversation.agent(BG)).thinkingLevel));
  await configureModel(conversation, { ...choice, effort });
}
