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
  type OperationReceipt,
  type PageQuery,
  type RewindRequest,
  type Session,
  type SubmitMessageRequest,
  type Thread,
} from '@cloud-swe/protocol';
import type { AnswerSecretRequest } from '@cloud-swe/protocol/environments';
import type { AnswerQuestionRequest } from '@cloud-swe/protocol/interaction';
import type { SessionCreation, StoredImageFile } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { type Conversation, type ConversationView, Harness } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle } from 'agents/lifecycle';
import { DurableObject } from 'cloudflare:workers';

import { catalogStub, credentialsStub, type Env } from '../env.ts';
import { type ApiFailure, failure, respond, type Result, success } from '../errors.ts';
import { gitCapability, refreshGitAccessIfNeeded } from '../git/access.ts';
import { registerInitialRepo, startInitialClone } from '../git/clone.ts';
import { readRepos } from '../git/repos.ts';
import { commandReconciler, interruptCommands, reconcileWithin } from '../sandbox/command-lifecycle.ts';
import { networkAuthorization } from '../sandbox/egress.ts';
import { environment } from '../sandbox/environment.ts';
import type { ToolHost } from '../sandbox/host.ts';
import {
  hasMessage,
  primaryThread,
  readSession,
  requireSession,
  threadOfConversation,
  updateThread,
  writeSession,
} from '../thread-store.ts';
import { toolRegistry } from '../tools/registry.ts';
import { reporterTask } from '../tools/subagent-tasks.ts';
import { type AttachmentFile, modelImageUrl, recordUpload, storedFile } from './attachments.ts';
import { type BackgroundAction, backgroundRequest } from './background.ts';
import { admitCancellation, executeCancellation } from './cancellation.ts';
import { startCompaction } from './compaction.ts';
import { rewind } from './conversations.ts';
import { events } from './events.ts';
import { followUpDelivery } from './follow-up-delivery.ts';
import { keepAliveJob } from './keep-alive.ts';
import { type MessageOrigin, messageReceipt, submitMessage } from './messages.ts';
import { modelAvailable, sessionModels } from './models.ts';
import { FIRST_CONVERSATION, openConversation, requireConversation } from './pi.ts';
import { conversationCommands, sessionProjection, threadProjection } from './projection.ts';
import { cancelWithSubagents, reportToParent, subagentHost } from './subagent-host.ts';
import { movesSummary, summaryWriter } from './summary.ts';
import { conversationState, history } from './transcript.ts';
import { readyWorkspace } from './workspace-ready.ts';

// Admission waits this long for orphans to stop, so a sandbox outage cannot hold a request open.
const RECONCILE_BEFORE_ADMISSION_MS = 10_000;

/**
 * One application session, the Session DO: one Pi harness, whose conversations it addresses by ID. Each thread's
 * active conversation takes messages, cancellations and compactions; any conversation can be read.
 */
export class SessionThread extends DurableObject<Env> {
  private readonly models = sessionModels(
    () => credentialsStub(this.env).modelKey(),
    (id) => modelImageUrl({ env: this.env, storage: this.ctx.storage }, id),
  );

  private readonly harness: PiHarness = new PiHarness({
    harness: async ({ storage, context, onWake }) => {
      const pi = await Harness.open(
        storage,
        {
          models: this.models,
          registry: toolRegistry(
            this.host,
            this.agents,
            this.Reporter,
            (provider, id) => this.models.getModel(provider, id) !== undefined,
          ),
          env: (target) => environment(this.host, String(target.conversationId)),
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

  private readonly host: ToolHost = {
    env: this.env,
    storage: this.ctx.storage,
    harness: this.harness,
    reconciler: this.reconciler,
  };

  private readonly streams = new Set<() => void>();

  private readonly agents = subagentHost(this.host, {
    admit: (conversationId, request, origin) => this.admit(conversationId, request, origin),
    cancel: (conversationId, request) => this.cancelOne(conversationId, request),
    publish: () => this.publish(),
  });

  private readonly Reporter = reporterTask(this.agents);

  private readonly followUps = followUpDelivery(
    { env: this.env, storage: this.ctx.storage },
    async (conversationId, request, origin) => (await this.admit(conversationId, request, origin)).ok,
    () => this.publish(),
  );

  private readonly summary = summaryWriter(this.host, () => this.lifecycle.start());

  private readonly lifecycle = Lifecycle.install(this)
    .use(this.harness)
    .use(this.reconciler)
    .use(this.keepAlive)
    .use(this.followUps.job)
    .use(this.summary.retry);

  /** The early 404: a Thread that holds no session answers before starting Pi, so an unknown ID writes nothing. */
  private async open(): Promise<ApiFailure | undefined> {
    if ((await readSession(this.ctx.storage)) === undefined) return failure('session_not_found');
    await this.lifecycle.start();

    return undefined;
  }

  /** A request its route refused. An unknown session's 404 still comes first, and Pi isn't started either way. */
  async refuse(code: ApiErrorCode): Promise<Response> {
    const known = (await readSession(this.ctx.storage)) !== undefined;

    return respond(failure(known ? code : 'session_not_found'));
  }

  async initialize(creation: SessionCreation): Promise<Session> {
    await this.lifecycle.start();
    const existing = await readSession(this.ctx.storage);

    if (existing !== undefined) return this.getSession();

    // Pi opened it with the harness, and keeps it after a lost creation receipt.
    const first = await requireConversation(this.harness, FIRST_CONVERSATION);

    await first.configure(
      {
        model: {
          provider: creation.model.provider,
          modelId: creation.model.id,
        },
      },
      BG,
    );

    const primary = {
      id: creation.sessionId,
      kind: 'primary',
      name: null,
      parentThreadId: null,
      conversationId: FIRST_CONVERSATION,
      title: null,
      cwd: null,
      worktree: null,
      createdAt: creation.createdAt,
    } as const;

    const session = {
      id: creation.sessionId,
      model: creation.model,
      workspace: { id: creation.workspaceId },
      environment: creation.request.environment ?? null,
      threads: [primary],
      createdAt: creation.createdAt,
    };

    // One write: a session that exists always has the repository it was created with.
    const { repo } = creation.request;

    await this.ctx.storage.transaction(async (tx) => {
      await writeSession(tx, session);

      if (repo) await registerInitialRepo(tx, repo);
    });

    if (repo) await startInitialClone(this.host, repo);

    return this.getSession();
  }

  // The RPC methods the session routes call answer with HTTP responses, from the domain's results.

  /** A user's message; one to a worker is also reported to its parent once it settles. */
  async submitMessage(conversationId: string, request: SubmitMessageRequest): Promise<Response> {
    const result = (await this.open()) ?? (await this.admit(conversationId, request, { source: 'user' }));

    if (result.ok) await reportToParent(this.host, this.Reporter, result.value, request);

    return respond(result, 202);
  }

  /**
   * The one way any input is admitted, to the active conversation of the thread that owns `conversationId`. `origin`
   * says who wrote it; private, so no RPC caller can claim to be the server or an agent.
   */
  private async admit(
    conversationId: string,
    request: SubmitMessageRequest,
    origin: MessageOrigin,
  ): Promise<Result<OperationReceipt>> {
    await this.lifecycle.start();
    const found = await this.conversation(conversationId);

    if (!found.ok) return found;

    // RPCs are resolved before the gate, so a slow Catalog or provider never holds other admissions.
    const modelReady = await modelAvailable(this.models, found.value);

    // A retry of an admitted message gets its receipt and never starts, pays for or replaces a sandbox; nor does a new
    // message the session would refuse for its conversation or model.
    if (!(await hasMessage(this.ctx.storage, request.operationId))) {
      const blocked =
        (await this.inactive(conversationId)) ?? (modelReady ? await readyWorkspace(this.host) : undefined);

      if (blocked) return blocked;

      // Writes a file, which resumes a paused E2B sandbox, so only after the cap check above.
      if (modelReady) await refreshGitAccessIfNeeded(this.host);
    }

    await reconcileWithin(this.host, RECONCILE_BEFORE_ADMISSION_MS);

    // Armed before admission, so a crash right after it still leaves the recovered run with a keep-alive. If the
    // message is refused, the job's first tick finds no run and ends.
    await this.keepAlive.watch();

    const result = await this.gate(async () =>
      submitMessage(this.host, await this.owner(conversationId), conversationId, request, modelReady, origin),
    );

    this.publish();

    return result;
  }

  /** Pi's handle on one of this session's conversations, or the 404 for an ID it doesn't have. */
  private async conversation(conversationId: string): Promise<Result<Conversation>> {
    const conversation = await openConversation(this.harness, conversationId);

    return conversation ? success(conversation) : failure('conversation_not_found');
  }

  private admissions: Promise<unknown> = Promise.resolve();

  /**
   * The admission gate: admissions, cancellations and rewinds run one at a time, so no check is raced by another's
   * write. An in-memory lock, not blockConcurrencyWhile: that holds back every other event, so Pi work started outside
   * it (a commit-triggered summary write, another conversation's run) could not finish while the gated code waited
   * behind it on Pi's storage queue, and the gate timed out and reset the Thread.
   */
  private gate<T>(work: () => Promise<T>): Promise<T> {
    const run = this.admissions.then(work);
    this.admissions = run.catch(() => undefined);

    return run;
  }

  /** The thread a conversation belongs to. Local storage and Pi reads only, so it is safe inside the admission gate. */
  private async owner(conversationId: string): Promise<Thread> {
    const thread = await threadProjection(
      this.host,
      threadOfConversation(await requireSession(this.ctx.storage), conversationId).id,
    );

    if (!thread) throw new Error('Missing thread');

    return thread;
  }

  /** The refusal for a write to a conversation its thread has moved off. */
  private async inactive(conversationId: string): Promise<ApiFailure | undefined> {
    const thread = threadOfConversation(await requireSession(this.ctx.storage), conversationId);

    return thread.conversationId === conversationId ? undefined : failure('conversation_not_active');
  }

  async cancelRun(conversationId: string, request: CancelRunRequest): Promise<Response> {
    const cancel = (id: string, each: CancelRunRequest) => this.cancelOne(id, each);

    return respond((await this.open()) ?? (await cancelWithSubagents(this.host, cancel, conversationId, request)), 202);
  }

  /** One thread's cancellation: admitted under the gate, executed outside it, so stopping work never holds admissions. */
  private async cancelOne(conversationId: string, request: CancelRunRequest): Promise<Result<CancelRunResponse>> {
    const found = await this.conversation(conversationId);

    if (!found.ok) return found;

    const admitted = await this.gate(async () =>
      admitCancellation(this.host, await this.owner(conversationId), conversationId, request),
    );

    if (!admitted.ok) return admitted;

    if (admitted.value.kind === 'accepted') return success(admitted.value.receipt);

    return executeCancellation(this.host, admitted.value.operation, (ids) => interruptCommands(this.host, ids));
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

    return conversationState(this.harness, session, await this.owner(conversationId), conversationId, view, commands);
  }

  async snapshot(conversationId: string): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    if (!found.ok) return respond(found);
    const watch = await found.value.watch(BG);

    try {
      return Response.json((await this.state(conversationId, watch.value, await this.workspaceState())).snapshot());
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
      workspace: () => this.workspaceState(),
    };

    return events(found.value, source, this.streams, after);
  }

  /** Sends every connected client a frame for a change Pi doesn't publish, and updates the list row. */
  private publish() {
    for (const listener of this.streams) listener();
    this.summary.changed();
  }

  /** Pi summarizes while the conversation keeps working; progress and failure reach clients through `Thread.compaction`. */
  async compact(conversationId: string, { instructions }: CompactRequest): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));
    const refused = found.ok ? await this.inactive(conversationId) : found;

    return respond(refused ?? (await startCompaction(this.harness, conversationId, instructions)), 202);
  }

  /** Going back: under the admission gate, so no message is admitted between the idle check and the move. */
  async rewind(conversationId: string, request: RewindRequest): Promise<Response> {
    const found = (await this.open()) ?? (await this.conversation(conversationId));

    if (!found.ok) return respond(found);
    const cut = async () => rewind(this.host, await this.owner(conversationId), conversationId, request);
    const result = await this.gate(cut);
    this.publish();

    return respond(result);
  }

  /** The user's answer to ask_user_question, delivered through the normal message path, which resumes the sandbox. */
  async answerQuestion(questionId: string, answer: AnswerQuestionRequest): Promise<Response> {
    const absent = await this.open();

    return absent ? respond(absent) : this.followUps.answerQuestion(questionId, answer);
  }

  /** The user's answer to request_network_secret. The value goes to the environment, never into this Thread. */
  async answerSecretRequest(requestId: string, answer: AnswerSecretRequest): Promise<Response> {
    const absent = await this.open();

    return absent ? respond(absent) : this.followUps.answerSecretRequest(requestId, answer);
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

  /** Whether this Thread holds a session, without starting Pi: an upload checks it before writing to R2. */
  async exists(): Promise<boolean> {
    return (await readSession(this.ctx.storage)) !== undefined;
  }

  /** A file the upload route has checked and stored in R2. */
  async recordUpload(id: string, file: AttachmentFile, stored: StoredImageFile): Promise<Response> {
    const absent = await this.open();

    if (!absent) return recordUpload(this.host, id, file, stored);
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

  async getReceipt(id: string): Promise<Response> {
    return respond((await this.open()) ?? (await messageReceipt(this.host, id)));
  }

  async session(): Promise<Response> {
    return respond((await this.open()) ?? success(await this.getSession()));
  }

  private async getSession(): Promise<Session> {
    await this.lifecycle.start();

    return sessionProjection(this.host, await this.workspaceState());
  }

  /** Renames the session's primary thread. Errors only through API_ERRORS; the route has checked the title. */
  async rename(title: string): Promise<Response> {
    const absent = await this.open();

    if (absent) return respond(absent);
    const { id } = primaryThread(await requireSession(this.ctx.storage));
    await this.ctx.storage.transaction((tx) => updateThread(tx, id, (primary) => ({ ...primary, title })));
    this.publish();

    return respond(success(await this.getSession()));
  }

  /** The one thing the session projection needs from outside this Thread, resolved before any admission gate. */
  private async workspaceState(): Promise<Session['workspace']['state']> {
    const saved = await requireSession(this.ctx.storage);

    return catalogStub(this.env)
      .workspaceState(saved.id, saved.workspace.id)
      .catch((): Session['workspace']['state'] => 'unreachable');
  }
}
