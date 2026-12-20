/**
 * Path: server/src/sessions/thread.ts
 * Used by: server/src/{env,index}.ts.
 * Purpose: The Thread DO, one per session: owns its PiHarness and wires model credentials, tools, message admission, cancellation and the read views.
 */

import {
  type ApiErrorCode,
  type CancelRunRequest,
  type CancelRunResponse,
  type CompactRequest,
  type ModelChoice,
  type OperationReceipt,
  type PageQuery,
  type RewindRequest,
  type Session,
  type SubmitMessageRequest,
} from '@cloud-swe/protocol';
import type { AnswerSecretRequest } from '@cloud-swe/protocol/environments';
import type { AnswerQuestionRequest } from '@cloud-swe/protocol/interaction';
import type { SessionCreation, StoredImageFile } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { type Conversation, type ConversationView, Harness } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { DurableObject } from 'cloudflare:workers';

import { credentialsStub, type Env } from '../env.ts';
import { type ApiFailure, failure, respond, type Result, success } from '../errors.ts';
import type { FollowUpHost } from '../follow-ups.ts';
import { gitCapability, refreshGitAccessIfNeeded } from '../git/access.ts';
import { readRepos } from '../git/repos.ts';
import { PollingJob } from '../polling-job.ts';
import { titlePrompt } from '../prompts/index.ts';
import { commandReconciler, interruptCommands, reconcileWithin } from '../sandbox/command-lifecycle.ts';
import { noteDevice, readDevice } from '../sandbox/device.ts';
import { networkAuthorization } from '../sandbox/egress.ts';
import { environment } from '../sandbox/environment.ts';
import type { ToolHost } from '../sandbox/host.ts';
import { changeSession, hasMessage, readMessage, readSession, requireSession } from '../thread-store.ts';
import { answerQuestion, deliverAnswers } from '../tools/questions.ts';
import { toolRegistry } from '../tools/registry.ts';
import { answerSecretRequest, deliverSecretAnswers, type SecretAnswerHost } from '../tools/secret-requests.ts';
import { timingSettings } from '../workspaces/settings.ts';
import { type AttachmentFile, modelImage, recordUpload, storedFile } from './attachments.ts';
import { type BackgroundAction, backgroundRequest } from './background.ts';
import { admitCancellation, executeCancellation } from './cancellation.ts';
import { startCompaction } from './compaction.ts';
import { rewind } from './conversations.ts';
import { claimDeletion, refusedIfGone, teardownThread, whileHeld } from './deletion.ts';
import { events } from './events.ts';
import { fileCleanupJob } from './file-deletes.ts';
import { keepAliveJob } from './keep-alive.ts';
import { messageReceipt, operationTaken, resolveUnresolvedMessage, submitMessage } from './messages.ts';
import { modelAvailable, sessionModels } from './models.ts';
import { openConversation } from './pi.ts';
import { conversationCommands, sessionProjection, workspaceState } from './projection.ts';
import { type SandboxRead, sandboxRead } from './sandbox-reads.ts';
import { changeModel, setUpSession } from './setup.ts';
import { movesSummary, summaryWriter } from './summary.ts';
import { type TitleHost, writeTitle } from './title.ts';
import { imageStore } from './tool-images.ts';
import { conversationState, history } from './transcript.ts';
import { readyWorkspace } from './workspace-ready.ts';

// Admission waits this long for orphans to stop, so a sandbox outage cannot hold a request open.
const RECONCILE_BEFORE_ADMISSION_MS = 10_000;

/**
 * One application session: one Pi harness, whose conversations it addresses by ID. Only the active one, the session's
 * `runtime.conversationId`, takes messages, cancellations and compactions; any can be read.
 */
export class SessionThread extends DurableObject<Env> {
  private readonly models = sessionModels(
    () => credentialsStub(this.env).modelKey(),
    (id) => modelImage(this.host, id),
  );

  private readonly harness: PiHarness = new PiHarness({
    harness: async ({ storage, context, onWake }) => {
      const pi = await Harness.open(
        storage,
        {
          models: this.models,
          registry: toolRegistry(this.host, imageStore(this.host)),
          env: () => environment(this.host),
          onWake,
          settings: { steeringMode: 'all', followUpMode: 'one-at-a-time' },
        },
        context,
      );

      // Pi's commits move the list row while no client watches, a run ending included. Opening writes it too, which
      // repairs a write lost to an eviction.
      pi.subscribeCommits((publication) => {
        if (movesSummary(publication)) this.summary.changed();
      });
      this.summary.changed();

      return pi;
    },
  });

  private readonly reconciler = commandReconciler(
    () => this.host,
    () => this.publish(),
  );

  private readonly keepAlive = keepAliveJob(
    () => this.host,
    () => this.publish(),
  );

  private readonly fileCleanup = fileCleanupJob(() => this.host);

  private readonly host: ToolHost = {
    env: this.env,
    storage: this.ctx.storage,
    harness: this.harness,
    reconciler: this.reconciler,
  };

  private readonly streams = new Set<() => void>();

  private readonly followUps: FollowUpHost = {
    storage: this.ctx.storage,
    deliver: (request) => this.deliverFollowUp(request),
    armDelivery: () => this.delivery.watch(),
    changed: () => this.publish(),
  };

  private readonly secretHost: SecretAnswerHost = { ...this.followUps, env: this.env };

  private readonly titleHost: TitleHost = {
    env: this.env,
    storage: this.ctx.storage,
    models: this.models,
    prompt: titlePrompt,
    changed: () => this.publish(),
  };

  /**
   * Delivers server-written follow-ups (answers, secret request outcomes) until each is admitted. Delivery is refused
   * while the session is settling or has no model, and can fail when a sandbox will not resume.
   */
  private readonly delivery: PollingJob = new PollingJob({
    capability: 'follow-up-delivery',
    job: 'follow-up-delivery',
    step: async () => {
      const owed = [await deliverAnswers(this.followUps), await deliverSecretAnswers(this.followUps)];

      return owed.some(Boolean);
    },
    everyMs: () => timingSettings(this.env).deliveryIntervalMs,
  });

  private readonly summary = summaryWriter(this.host, () => this.lifecycle.start());

  private readonly lifecycle = Lifecycle.install(this)
    .use(this.harness)
    .use(this.reconciler)
    .use(this.keepAlive)
    .use(this.delivery)
    .use(this.fileCleanup.job)
    .use(this.summary.retry);

  /** The early 404: a Thread that holds no session answers before starting Pi, so an unknown ID writes nothing. */
  private async open(): Promise<ApiFailure | undefined> {
    if ((await readSession(this.ctx.storage)) === undefined) return failure('session_not_found');
    await this.lifecycle.start();

    return undefined;
  }

  /** A request its route refused. An unknown session's 404 still comes first, and Pi isn't started either way. */
  async refuse(code: ApiErrorCode): Promise<Response> {
    return respond(failure((await this.exists()) ? code : 'session_not_found'));
  }

  async initialize(creation: SessionCreation): Promise<Session> {
    await this.lifecycle.start();

    if ((await readSession(this.ctx.storage)) === undefined) await setUpSession(this.host, creation);

    return this.getSession();
  }

  // The RPC methods the session routes call answer with HTTP responses, from the domain's results.

  async submitMessage(conversationId: string, request: SubmitMessageRequest): Promise<Response> {
    const refused = refusedIfGone(this.ctx);

    return respond((await this.open()) ?? (await this.admit(conversationId, request).catch(refused)), 202);
  }

  /** `system` marks a message the server wrote rather than the user. Private, so no RPC caller can set it. */
  private async admit(
    conversationId: string,
    request: SubmitMessageRequest,
    system?: true,
  ): Promise<Result<OperationReceipt>> {
    await this.lifecycle.start();
    const found = await this.conversation(conversationId);

    if (!found.ok) return found;

    // RPCs are resolved before the gate, because a throw inside it resets the Thread.
    const modelReady = await modelAvailable(this.models, found.value);

    // A retry of an admitted message gets its receipt and never starts, pays for or replaces a sandbox; nor does a new
    // message the session would refuse for its conversation, its model or an operation ID another request took.
    const retry = await hasMessage(this.ctx.storage, request.operationId);

    if (!retry) {
      const blocked =
        (await operationTaken(this.ctx.storage, request.operationId)) ??
        (await this.inactive(conversationId)) ??
        (modelReady ? await readyWorkspace(this.host) : undefined);

      if (blocked) return blocked;

      // Writes a file, which resumes a paused E2B sandbox, so only after the cap check above.
      if (modelReady) await refreshGitAccessIfNeeded(this.host);
    }

    await reconcileWithin(this.host, RECONCILE_BEFORE_ADMISSION_MS);
    const workspace = await workspaceState(this.host);

    // Armed before admission, so a crash right after it still leaves the recovered run with a keep-alive. If the
    // message is refused, the job's first tick finds no run and ends.
    await this.keepAlive.watch();

    const result = await whileHeld(this.ctx, async () => {
      await resolveUnresolvedMessage(this.host, conversationId, modelReady, request.operationId);

      return submitMessage(
        this.host,
        await sessionProjection(this.host, workspace),
        conversationId,
        request,
        modelReady,
        system,
      );
    });

    this.publish();

    // A message Pi refused as busy may have put attachments back past the unsent bound, owing their files a delete.
    if (!result.ok && result.code === 'session_busy') this.ctx.waitUntil(this.fileCleanup.settle());

    // Each new user message tries once while the title is provisional, beside the run and never in its way.
    if (result.ok && !system && !retry) this.ctx.waitUntil(writeTitle(this.titleHost));

    return result;
  }

  /** Pi's handle on one of this session's conversations, or the 404 for an ID it doesn't have. */
  private async conversation(conversationId: string): Promise<Result<Conversation>> {
    const conversation = await openConversation(this.harness, conversationId);

    return conversation ? success(conversation) : failure('conversation_not_found');
  }

  /** The refusal for a write to a conversation the session has moved off. */
  private async inactive(conversationId: string): Promise<ApiFailure | undefined> {
    const saved = await requireSession(this.ctx.storage);

    return saved.runtime.conversationId === conversationId ? undefined : failure('conversation_not_active');
  }

  async cancelRun(conversationId: string, request: CancelRunRequest): Promise<Response> {
    return respond((await this.open()) ?? (await this.cancel(conversationId, request)), 202);
  }

  private async cancel(conversationId: string, request: CancelRunRequest): Promise<Result<CancelRunResponse>> {
    const found = await this.conversation(conversationId);

    if (!found.ok) return found;
    const workspace = await workspaceState(this.host);

    const admitted = await whileHeld(this.ctx, async () =>
      admitCancellation(this.host, await sessionProjection(this.host, workspace), conversationId, request),
    );

    if (!admitted.ok) return admitted;

    if (admitted.value.kind === 'accepted') return success(admitted.value.receipt);
    this.publish();

    try {
      return await executeCancellation(this.host, admitted.value.operation, (ids) => interruptCommands(this.host, ids));
    } finally {
      this.publish();
    }
  }

  async history(conversationId: string, query: PageQuery): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    if (!found.ok) return respond(found);
    const commands = await conversationCommands(this.host, conversationId);

    return respond(await history(this.harness, await this.getSession(), conversationId, query, commands));
  }

  /** The conversation as Pi's view shows it. Reads only this Thread's storage and Pi, never another object. */
  private async state(conversationId: string, view: ConversationView, workspace: Session['workspace']['state']) {
    const commands = await conversationCommands(this.host, conversationId);
    const session = await sessionProjection(this.host, workspace);

    return conversationState(this.harness, session, conversationId, view, commands);
  }

  async snapshot(conversationId: string): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    if (!found.ok) return respond(found);
    const watch = await found.value.watch(BG);

    try {
      return Response.json((await this.state(conversationId, watch.value, await workspaceState(this.host))).snapshot());
    } finally {
      await watch.stop();
    }
  }

  /** The conversation's event stream, resumed after the entry `after` names when it can be. */
  async events(conversationId: string, after?: string): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    if (!found.ok) return respond(found);

    const source = {
      read: (view: ConversationView, workspace: Session['workspace']['state']) =>
        this.state(conversationId, view, workspace),
      workspace: () => workspaceState(this.host),
    };

    return events(found.value, source, this.streams, after, timingSettings(this.env).sseHeartbeatMs);
  }

  /** Sends every connected client a frame for a change Pi doesn't publish, and updates the list row. */
  private publish() {
    for (const listener of this.streams) listener();
    this.summary.changed();
  }

  /** Starts Pi's summary under the gate, so no rewind lands in between; clients follow it in `Session.compaction`. */
  async compact(conversationId: string, { instructions }: CompactRequest): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    const start = async () =>
      (await this.inactive(conversationId)) ?? startCompaction(this.harness, conversationId, instructions);

    return respond(found.ok ? await whileHeld(this.ctx, start) : found, 202);
  }

  /** Going back: under the admission gate, so no message is admitted between the idle check and the move. */
  async rewind(conversationId: string, request: RewindRequest): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    if (!found.ok) return respond(found);
    const workspace = await workspaceState(this.host);
    const cut = async () => rewind(this.host, await sessionProjection(this.host, workspace), conversationId, request);
    const result = await whileHeld(this.ctx, cut);
    this.publish();

    return respond(result);
  }

  /** The user's answer to ask_user_question, delivered through the normal message path, which resumes the sandbox. */
  async answerQuestion(questionId: string, answer: AnswerQuestionRequest): Promise<Response> {
    const absent = await this.open();

    return absent ? respond(absent) : answerQuestion(this.followUps, questionId, answer);
  }

  /** The user's answer to request_network_secret. The value goes to the environment, never into this Thread. */
  async answerSecretRequest(requestId: string, answer: AnswerSecretRequest): Promise<Response> {
    const absent = await this.open();

    return absent ? respond(absent) : answerSecretRequest(this.secretHost, requestId, answer);
  }

  /**
   * Admission of an answer or a secret request's outcome through the normal message path. False means try again later.
   * It goes to the active conversation, the only one that runs; a retry goes where its admission began, so it is never
   * lost to a conflict or delivered twice.
   */
  private async deliverFollowUp(request: SubmitMessageRequest): Promise<boolean> {
    const admitted = await readMessage(this.ctx.storage, request.operationId);

    const conversationId =
      admitted?.receipt.conversationId ?? (await requireSession(this.ctx.storage)).runtime.conversationId;

    // The same path as a client message: a stopped sandbox resumes and the keep-alive starts.
    return (await this.admit(conversationId, request, true)).ok;
  }

  /** Private RPC for the Git proxy: whether this capability token may reach GitHub now. */
  authorizeGit(token: string) {
    return gitCapability(this.host, token);
  }

  /**
   * Private RPC for the network proxy: whether this token may use the session's network secrets, which ones, and the
   * base repository, whose owner a GitHub call that names no account acts for.
   */
  async authorizeNetwork(token: string) {
    const authorization = await networkAuthorization(this.host, token);

    if (!authorization.ok) return authorization;
    const base = (await readRepos(this.ctx.storage)).find((repo) => repo.base);

    return { ...authorization, baseRepo: base?.url ?? null };
  }

  /** Private RPC for the network proxy: the Revyl device session a request it forwarded for this session named. */
  noteDevice(revylSession: string): Promise<void> {
    return noteDevice(this.ctx.storage, revylSession);
  }

  /** The app's Device panel: the device the agent drives, asked of its provider now. Never wakes the sandbox. */
  async device(): Promise<Response> {
    return respond((await this.open()) ?? (await readDevice(this.host)));
  }

  /** Whether this Thread holds a session, without starting Pi: an upload checks it before writing to R2. */
  async exists(): Promise<boolean> {
    return (await readSession(this.ctx.storage)) !== undefined;
  }

  /** A file the upload route has checked and stored in R2. */
  async recordUpload(id: string, file: AttachmentFile, stored: StoredImageFile): Promise<Response> {
    const absent = await this.open();

    if (!absent) return recordUpload(this.host, this.fileCleanup.settle, id, file, stored);
    await this.env.ATTACHMENTS.delete(stored.key);

    return respond(absent);
  }

  async attachmentFile(id: string, file: AttachmentFile): Promise<Result<StoredImageFile>> {
    return (await this.open()) ?? (await storedFile(this.ctx.storage, id, file));
  }

  /** The app's output reads and stops of background commands. */
  async background(action: BackgroundAction): Promise<Response> {
    return respond((await this.open()) ?? (await backgroundRequest(this.host, action, () => this.publish())));
  }

  async sandboxRead(read: SandboxRead): Promise<Response> {
    return respond((await this.open()) ?? (await sandboxRead(this.host, read)));
  }

  async getReceipt(id: string): Promise<Response> {
    return respond((await this.open()) ?? (await messageReceipt(this.host, id)));
  }

  async session(): Promise<Response> {
    return respond((await this.open()) ?? success(await this.getSession()));
  }

  private async getSession(): Promise<Session> {
    await this.lifecycle.start();

    return sessionProjection(this.host, await workspaceState(this.host));
  }

  /** Renames, archives or unarchives the session, or picks its model; repeating a change changes nothing. */
  async update(change: { title?: string; archived?: boolean; model?: ModelChoice }): Promise<Response> {
    const absent = change.model ? await this.open() : undefined;

    if (absent) return respond(absent);

    // Under the gate a deletion's claim takes, so a claim never lands between the read and the write.
    const updated = await whileHeld(this.ctx, async () => {
      if (!(await changeSession(this.ctx.storage, change))) return failure('session_not_found');

      if (change.model) await changeModel(this.host, change.model);

      return success(undefined);
    });

    if (!updated.ok) return respond(updated);
    this.publish();

    return respond(await this.getSession().then(success, refusedIfGone(this.ctx)));
  }

  /** Private RPC for the Catalog's deletion: removes the session row if it is still archived since `cutoff` or before. */
  claimDeletion(cutoff: string) {
    return claimDeletion(this.ctx, cutoff);
  }

  /** Private RPC for the Catalog's deletion: stops any run and empties this Thread for good. */
  async teardown(): Promise<void> {
    await teardownThread({ storage: this.ctx.storage, harness: this.harness, lifecycle: this.lifecycle });
  }
}
