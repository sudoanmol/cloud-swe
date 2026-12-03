/**
 * Path: server/src/sessions/catalog.ts
 * Used by: server/src/{env,index}.ts.
 * Purpose: The Catalog DO: the account-wide session lists, their search and the workspace index, session creation, the private RPC a Thread uses to reach its sandbox and update its list row, and the alarm that deletes idle sandboxes and expired archived sessions.
 */

import { type CreateSessionRequest, CreateSessionResponse, type Session, sessionSummary } from '@cloud-swe/protocol';
import { StoredSessionSummary, type WorkspaceRecord } from '@cloud-swe/protocol/storage';
import { DurableObject } from 'cloudflare:workers';

import { credentialsStub, type Env, threadStub } from '../env.ts';
import { apiError, handleError } from '../errors.ts';
import {
  allSummaries,
  fillSummaries,
  indexSession,
  isDeleted,
  listSummaries,
  readCreation,
  readWorkspace,
  type SessionList,
  wakeBy,
  writeSummary,
} from './catalog-store.ts';
import { admitCreation } from './create.ts';
import { runDeletions, scheduleArchived } from './deletion.ts';
import { searchPage } from './search.ts';
import { storedSummary } from './summary.ts';
import { WorkspaceLifecycle } from './workspace-lifecycle.ts';

/** Personal account's index, creation intents and workspace records; never another agent runtime. */
const RESUME_REFUSED = {
  limit: 'The session workspace is stopped and the sandbox limit is reached; stop another session to resume it',
  expired: 'The session workspace was deleted or its saved disk expired',
  unavailable: 'The session workspace is stopped and could not be resumed; try again',
} as const;

export class Catalog extends DurableObject<Env> {
  private readonly workspaces: WorkspaceLifecycle;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.workspaces = new WorkspaceLifecycle(ctx, env);
    void ctx.blockConcurrencyWhile(() => fillSummaries(ctx.storage));
  }

  /** Creates the session, or returns the one this operation ID already created. The route has checked the request. */
  async createSession(request: CreateSessionRequest): Promise<Response> {
    try {
      const storage = this.ctx.storage;
      const { environment, operationId } = request;

      // Checked only before admission: a retry or a replacement sandbox never depends on the environment still existing.
      if (
        environment &&
        !(await readCreation(storage, operationId)) &&
        !(await credentialsStub(this.env).hasEnvironment(environment))
      ) {
        return apiError('unknown_environment');
      }

      const admitted = await this.workspaces.admit(() => admitCreation(storage, this.env, request));

      if (admitted instanceof Response) return admitted;
      const { creation, replay } = admitted;

      // A retry never brings back a session deleted since.
      if (replay && (await isDeleted(storage, creation.sessionId))) return apiError('session_not_found');
      await this.workspaces.ensure(creation);
      const session = await threadStub(this.env, creation.sessionId).initialize(creation);

      await indexSession(storage, creation, storedSummary(sessionSummary(session, null)));

      return Response.json(CreateSessionResponse.parse({ operationId, session }), { status: replay ? 200 : 201 });
    } catch (error) {
      if (error instanceof Error) return handleError(error);
      throw error;
    }
  }

  /** A page of a list, read from list rows alone: no session is asked. `before` is a previous page's last key. */
  async listSessions(list: SessionList, before: string | undefined, limit: number) {
    return listSummaries(this.ctx.storage, list, before, limit);
  }

  /**
   * Every session whose list row matches `query`, from both lists, read from list rows alone: no session is asked.
   * `after` is a previous page's last position.
   */
  async searchSessions(query: string, after: string | undefined, limit: number) {
    return searchPage(await allSummaries(this.ctx.storage), query, after, limit);
  }

  /** Private RPC: a session's list row, written by the session whenever its summary changes. */
  async writeSummary(row: StoredSessionSummary): Promise<void> {
    const parsed = StoredSessionSummary.parse(row);

    await writeSummary(this.ctx.storage, parsed);
    await scheduleArchived(this.ctx.storage, this.env, parsed);
  }

  /** A deleted session's Thread gets no sandbox: its tools fail, and nothing is resumed or replaced for it. */
  private async ownedWorkspace(sessionId: string, workspaceId: string) {
    if (await isDeleted(this.ctx.storage, sessionId)) throw new Error('The session was deleted');
    const workspace = await readWorkspace(this.ctx.storage, workspaceId);

    if (workspace?.sessionId !== sessionId) throw new Error('Workspace binding mismatch');

    return workspace;
  }

  // Private RPC: callers cannot select a sandbox through a public tool argument.
  // Refuses a sandbox known to be stopped or deleted, so a tool says why instead of failing opaquely.
  async workspaceBinding(sessionId: string, workspaceId: string): Promise<WorkspaceRecord> {
    const workspace = await this.ownedWorkspace(sessionId, workspaceId);

    if (workspace.state === 'deleted') throw new Error('The session workspace was deleted or its saved disk expired');

    // The provider may pause a sandbox mid-run between keep-alive ticks. Its tools resume it, within the cap.
    if (workspace.state === 'stopped') {
      const resumed = await this.workspaces.resume(workspace);

      if (!resumed.ok) throw new Error(RESUME_REFUSED[resumed.reason]);
    }

    return {
      id: workspace.id,
      sessionId: workspace.sessionId,
      provider: workspace.provider,
      sandboxId: workspace.sandboxId,
    };
  }

  /**
   * Private RPC: the start of client activity, such as the app reading files or changes. Wakes a stopped sandbox
   * through resume(), under the cap, and counts as activity; never starts a run or replaces a deleted sandbox. The
   * caller ends it with `clientActivityDone` once its call reached the sandbox.
   */
  async clientActivity(
    sessionId: string,
    workspaceId: string,
  ): Promise<{ ok: true; workspace: WorkspaceRecord } | { ok: false; reason: 'limit' | 'expired' | 'unavailable' }> {
    const entry = await this.ownedWorkspace(sessionId, workspaceId);
    const woken = await this.workspaces.resume(entry);

    if (!woken.ok) return woken;

    return {
      ok: true,
      workspace: { id: entry.id, sessionId: entry.sessionId, provider: entry.provider, sandboxId: entry.sandboxId },
    };
  }

  /** Private RPC: the end of client activity: the sandbox's deadline becomes the idle TTL from now. */
  async clientActivityDone(sessionId: string, workspaceId: string): Promise<void> {
    await this.workspaces.renewIdle(await this.ownedWorkspace(sessionId, workspaceId));
  }

  /**
   * Private RPC: the binding of a sandbox the provider says is running right now, for background output and stop,
   * which never wake it. Any other state comes back with no binding. Nothing else runs in the Catalog between the look
   * and the answer, so a stored `stopped` can't sneak in; a pause at the provider after it still can.
   */
  async runningWorkspace(
    sessionId: string,
    workspaceId: string,
  ): Promise<{ state: Session['workspace']['state']; workspace?: WorkspaceRecord }> {
    const entry = await this.ownedWorkspace(sessionId, workspaceId);
    const state = await this.workspaces.state(entry, true);

    if (state !== 'running') return { state };

    return {
      state,
      workspace: { id: entry.id, sessionId: entry.sessionId, provider: entry.provider, sandboxId: entry.sandboxId },
    };
  }

  /** The state clients see. `fresh` skips the short-lived cache. */
  async workspaceState(sessionId: string, workspaceId: string, fresh = false): Promise<Session['workspace']['state']> {
    return this.workspaces.state(await this.ownedWorkspace(sessionId, workspaceId), fresh);
  }

  async resumeWorkspace(sessionId: string, workspaceId: string) {
    return this.workspaces.resume(await this.ownedWorkspace(sessionId, workspaceId));
  }

  async replaceWorkspace(sessionId: string, oldWorkspaceId: string) {
    return this.workspaces.replace(await this.ownedWorkspace(sessionId, oldWorkspaceId));
  }

  async keepAlive(sessionId: string, workspaceId: string, mode: 'active' | 'finished') {
    return this.workspaces.keepAlive(await this.ownedWorkspace(sessionId, workspaceId), mode);
  }

  /** Deletions first, so the sweep deletes the sandboxes they hand it on the same wake. */
  override async alarm(): Promise<void> {
    const next = Math.min(await runDeletions(this.ctx.storage, this.env), await this.workspaces.sweep());

    // Never later than an alarm set while this one ran, such as a replacement sandbox adopted after a deletion.
    if (next !== Infinity) await wakeBy(this.ctx.storage, Math.max(next, Date.now() + 1000));
  }
}
