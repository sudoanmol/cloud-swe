/**
 * Path: server/src/sessions/setup.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: A session's own settings: its first state when the Catalog creates it, and a later change of its model or effort.
 */

import type { ModelChoice } from '@cloud-swe/protocol';
import type { SessionCreation } from '@cloud-swe/protocol/storage';

import { registerInitialRepo, startInitialClone } from '../git/clone.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { requireSession, writeSession } from '../thread-store.ts';
import { chooseModel } from './models.ts';
import { FIRST_CONVERSATION, requireConversation } from './pi.ts';

/** Writes a new session: its model on Pi's first conversation, then its record and repository in one write. */
export async function setUpSession(host: ToolHost, creation: SessionCreation): Promise<void> {
  // Pi makes its first conversation only when asked, and keeps it after a lost creation receipt.
  await host.harness.root();
  await chooseModel(await requireConversation(host.harness, FIRST_CONVERSATION), creation.model);

  const session = {
    id: creation.sessionId,
    runtime: { conversationId: FIRST_CONVERSATION },
    model: creation.model,
    workspace: { id: creation.workspaceId },
    environment: creation.request.environment ?? null,
    title: null,
    titleFrom: null,
    archivedAt: null,
    createdAt: creation.createdAt,
  };

  // One write: a session that exists always has the repository it was created with.
  const { repo } = creation.request;

  await host.storage.transaction(async (tx) => {
    await writeSession(tx, session);

    if (repo) await registerInitialRepo(tx, repo);
  });

  if (repo) await startInitialClone(host, repo);
}

/**
 * Points the active conversation at another model or effort. Pi reads both before every model request, so a run in
 * progress continues with them; a fork and a rewind's new conversation copy them.
 */
export async function changeModel(host: ToolHost, choice: ModelChoice): Promise<void> {
  const { runtime } = await requireSession(host.storage);

  await chooseModel(await requireConversation(host.harness, runtime.conversationId), choice);
}
