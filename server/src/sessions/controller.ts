/**
 * Path: server/src/sessions/controller.ts
 * Used by: server/src/sessions/{registry,routes}.ts.
 * Purpose: One session at work: the only owner of its Pi harness, wiring its models, tools and background jobs together, and every request a client makes of it.
 */

import { rm } from 'node:fs/promises';

import type {
  CancelRunRequest,
  CancelRunResponse,
  CompactRequest,
  OperationReceipt,
  PageQuery,
  RewindRequest,
  Session,
  Snapshot,
  SubmitMessageRequest,
  UpdateSessionRequest,
} from '@cloud-swe/protocol';
import type { AnswerSecretRequest } from '@cloud-swe/protocol/environments';
import type { AnswerQuestionRequest } from '@cloud-swe/protocol/interaction';
import type { SessionCreation } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type { Conversation, ConversationView, Harness } from '@earendil-works/pi-durable';
import { Effect } from 'effect';

import { oneAtATime } from '../concurrency.ts';
import { type ApiFailure, failure, type Result, success } from '../errors.ts';
import type { FollowUpHost } from '../follow-ups.ts';
import { fitsModel } from '../models.ts';
import { reconcileWithin } from '../sandbox/command-lifecycle.ts';
import { Job } from '../scheduler.ts';
import { answerQuestion, deliverAnswers } from '../tools/questions.ts';
import { answerSecretRequest, deliverSecretAnswers } from '../tools/secret-requests.ts';
import { releaseSession, sessionCreation } from '../workspaces/store.ts';
import { movesActivity, saveActivity } from './activity.ts';
import { type BackgroundAction, backgroundRequest } from './background.ts';
import { admitCancellation, executeCancellation } from './cancellation.ts';
import { startCompaction } from './compaction.ts';
import { rewind } from './conversations.ts';
import { events, STREAM_WINDOW } from './events.ts';
import { piFile, type SessionDeps, type SessionHost, sessionHost } from './host.ts';
import { checkActive, keepAlive } from './keep-alive.ts';
import { messageReceipt, operationTaken, resolveUnresolvedMessage, submitMessage } from './messages.ts';
import { readyProvider } from './models.ts';
import { conversationCommands, sessionProjection } from './projection.ts';
import { type SandboxRead, sandboxRead } from './sandbox-reads.ts';
import { changeModel, setUpSession } from './setup.ts';
import { writeTitle } from './title.ts';
import { conversationState, history } from './transcript.ts';
import { readyWorkspace } from './workspace-ready.ts';

type WorkspaceState = Session['workspace']['state'];

// Admission waits this long for orphans to stop, so a sandbox outage cannot hold a request open.
const RECONCILE_BEFORE_ADMISSION_MS = 10_000;

// A session nothing uses closes its Pi file after about this long.
const IDLE_MS = 10 * 60 * 1000;

// A list row that could not be saved is tried again this often.
const ACTIVITY_RETRY_MS = 30_000;

// Closing waits this long for a running step or tool, which a sandbox outage can hold up.
const CLOSE_WITHIN_MS = 10_000;

/** Held by whatever decides on the session's state and then writes it: admissions, rewinds, changes and deletion. */
const admission = oneAtATime<SessionController>();

/**
 * One application session: one Pi harness, whose conversations it addresses by ID. Only the active one, the session's
 * `runtime.conversationId`, takes messages, cancellations and compactions; any can be read.
 */
export class SessionController {
  private readonly host: SessionHost;
  private readonly store: SessionHost['store'];
  private readonly streams = new Set<() => void>();
  // Requests being answered now.
  private inFlight = 0;

  private readonly keepAlive: Job;
  private readonly delivery: Job;
  private readonly activity: Job;
  private readonly rest: Job;

  private readonly followUps: FollowUpHost;

  constructor(deps: SessionDeps, id: string) {
    const { env } = deps;
    const changed = () => this.publish();
    this.host = sessionHost(deps, id, { changed, opened: (pi) => this.follow(pi) });
    this.store = this.host.store;
    const { store } = this;

    this.followUps = {
      store,
      deliver: (request) => this.deliverFollowUp(request),
      armDelivery: () => this.delivery.watch(),
      changed,
    };

    this.keepAlive = new Job({
      name: 'keep-alive',
      step: async () => keepAlive(this.host, await admission(this, () => checkActive(this.host)), changed),
      everyMs: env.KEEPALIVE_INTERVAL_SECONDS * 1000,
      firstAfterMs: 0,
    });

    // Delivers server-written follow-ups (answers, secret request outcomes) until each is admitted. Delivery is refused
    // while the session is settling or has no model, and can fail when a sandbox will not resume.
    this.delivery = new Job({
      name: 'follow-up-delivery',
      step: async () => {
        const owed = [await deliverAnswers(this.followUps), await deliverSecretAnswers(this.followUps)];

        return owed.some(Boolean);
      },
      everyMs: env.DELIVERY_INTERVAL_MS,
    });

    this.activity = new Job({
      name: 'activity',
      step: async () => {
        await saveActivity(this.host);

        return false;
      },
      everyMs: ACTIVITY_RETRY_MS,
      firstAfterMs: 0,
    });

    this.rest = new Job({
      name: 'rest',
      step: async () => this.used() || !this.host.harness.rest(),
      everyMs: IDLE_MS,
    });
  }

  /** Whether anything may hold a handle on Pi's conversations now. */
  private used(): boolean {
    const jobs = [this.host.reconciler, this.keepAlive, this.delivery, this.activity];

    return this.inFlight > 0 || this.streams.size > 0 || jobs.some(({ active }) => active);
  }

  /** Runs each time Pi opens. Its commits can change the list row while no client watches, a run's end included. */
  private follow(pi: Harness) {
    pi.observeCommits({
      advance: (publication) => {
        if (movesActivity(publication)) this.activity.watch();
      },
      end: () => undefined,
    });
    // Also when it opens, for a change a crash kept from the row.
    this.activity.watch();
    this.rest.watch();
  }

  /** Goes on with the work a stopped server left: runs, open commands and undelivered follow-ups. */
  resume() {
    this.keepAlive.watch();
    this.host.reconciler.watch();
    this.delivery.watch();
  }

  /** Stops the session's work, which goes on when it is next opened. */
  async close(): Promise<void> {
    const { harness, reconciler } = this.host;
    const jobs = [reconciler, this.keepAlive, this.delivery, this.activity, this.rest];

    await Effect.tryPromise(() => Promise.all([...jobs.map((job) => job.stop()), harness.close()])).pipe(
      Effect.timeout(CLOSE_WITHIN_MS),
      Effect.ignore,
      Effect.runPromise,
    );
  }

  /**
   * Deletes the session for good if it is still archived since `cutoff` or before; returns whether it did. Its row goes
   * first, so every request answers 404 from then on, and its sandboxes pass to the sweep.
   */
  async remove(cutoff: string): Promise<boolean> {
    const claimed = await admission(this, async () =>
      this.store.transaction(() => {
        const archivedAt = this.store.session()?.archivedAt;

        if (!archivedAt || archivedAt > cutoff) return false;
        releaseSession(this.store.db, this.store.id);
        this.store.deleteSession();

        return true;
      }),
    );

    if (!claimed) return false;
    await this.close();
    const file = piFile(this.host.env.DATA_DIR, this.store.id);
    await Promise.all(['', '-wal', '-shm'].map((suffix) => rm(file + suffix, { force: true })));
    await this.host.attachments.removeAll();

    return true;
  }

  /** Runs one request. A session deleted before or during it is that request's 404. */
  private async use<T>(work: () => Promise<Result<T>>): Promise<Result<T>> {
    this.inFlight++;

    try {
      return this.store.session() ? await work() : failure('session_not_found');
    } catch (error) {
      if (this.store.session()) throw error;

      return failure('session_not_found');
    } finally {
      this.inFlight--;
    }
  }

  /** Runs `work` once no other admission is under way, unless the session was deleted meanwhile. */
  private held<T>(work: () => Promise<Result<T>>): Promise<Result<T>> {
    return admission(this, async () => (this.store.session() ? work() : failure('session_not_found')));
  }

  /** Sends every connected client a frame for a change Pi doesn't publish, and updates the list row. */
  private publish() {
    for (const listener of this.streams) listener();
    this.activity.watch();
  }

  /** Pi's handle on one of this session's conversations, or the 404 for an ID it doesn't have. */
  private async conversation(conversationId: string): Promise<Result<Conversation>> {
    const conversation = await this.host.harness.conversation(conversationId);

    return conversation ? success(conversation) : failure('conversation_not_found');
  }

  /** As `use`, for a request about one conversation. */
  private useConversation<T>(id: string, work: (conversation: Conversation) => Promise<Result<T>>): Promise<Result<T>> {
    return this.use(async () => {
      const found = await this.conversation(id);

      return found.ok ? work(found.value) : found;
    });
  }

  /** The refusal for a write to a conversation the session has moved off. */
  private inactive(conversationId: string): ApiFailure | undefined {
    return this.store.requireSession().runtime.conversationId === conversationId
      ? undefined
      : failure('conversation_not_active');
  }

  /** The one part of the public session that may ask the sandbox's provider, so it is looked up outside the lock. */
  private async workspaceState(): Promise<WorkspaceState> {
    const { id, workspace } = this.store.requireSession();

    return this.host.workspaces.state(id, workspace.id).catch((): WorkspaceState => 'unreachable');
  }

  private async view(): Promise<Session> {
    return sessionProjection(this.host, await this.workspaceState());
  }

  /** Sets the session up from its creation, once. */
  initialize(creation: SessionCreation): Promise<Result<Session>> {
    return admission(this, async () => {
      if (!sessionCreation(this.store.db, creation.sessionId)) return failure('session_not_found');

      if (!this.store.session()) await setUpSession(this.host, creation);

      return success(await this.view());
    });
  }

  session(): Promise<Result<Session>> {
    return this.use(async () => success(await this.view()));
  }

  submitMessage(conversationId: string, request: SubmitMessageRequest): Promise<Result<OperationReceipt>> {
    return this.use(() => this.admit(conversationId, request));
  }

  /** `system` marks a message the server wrote rather than the user. */
  private async admit(
    conversationId: string,
    request: SubmitMessageRequest,
    system?: true,
  ): Promise<Result<OperationReceipt>> {
    const { host, store } = this;
    const found = await this.conversation(conversationId);

    if (!found.ok) return found;
    const ready = await readyProvider(host.models, found.value);

    // A retry of an admitted message gets its receipt and never starts, pays for or replaces a sandbox; nor does a new
    // message the session would refuse for its conversation, its model or an operation ID another request took.
    const retry = store.operationKind(request.operationId) === 'message';

    if (!retry) {
      const blocked =
        operationTaken(store, request.operationId) ??
        this.inactive(conversationId) ??
        (ready.ok ? await readyWorkspace(host) : undefined);

      if (blocked) return blocked;
    }

    await reconcileWithin(host, RECONCILE_BEFORE_ADMISSION_MS);
    const workspace = await this.workspaceState();

    try {
      const result = await this.held(async () => {
        await resolveUnresolvedMessage(host, conversationId, ready.ok, request.operationId);
        const session = await sessionProjection(host, workspace);

        return submitMessage(host, session, conversationId, request, ready, system);
      });

      // Each new user message tries once while the title is provisional, beside the run and never in its way.
      if (ready.ok && result.ok && !system && !retry)
        void writeTitle({ ...host, provider: ready.value, changed: () => this.publish() });

      return result;
    } finally {
      // Also after a refusal: the sandbox may have been woken for the message, and the first step sets its deadline.
      this.keepAlive.watch();
      this.publish();
    }
  }

  cancelRun(conversationId: string, request: CancelRunRequest): Promise<Result<CancelRunResponse>> {
    return this.useConversation(conversationId, async () => {
      const workspace = await this.workspaceState();

      const admitted = await this.held(async () =>
        admitCancellation(this.host, await sessionProjection(this.host, workspace), conversationId, request),
      );

      if (!admitted.ok) return admitted;

      if (admitted.value.kind === 'accepted') return success(admitted.value.receipt);
      this.publish();

      try {
        return await executeCancellation(this.host, admitted.value.operation);
      } finally {
        this.publish();
      }
    });
  }

  history(conversationId: string, query: PageQuery) {
    return this.useConversation(conversationId, async () =>
      history(
        this.host.harness,
        await this.view(),
        conversationId,
        query,
        conversationCommands(this.store, conversationId),
      ),
    );
  }

  /** The conversation as Pi's view shows it. */
  private async state(conversationId: string, view: ConversationView, workspace: WorkspaceState) {
    const commands = conversationCommands(this.store, conversationId);
    const session = await sessionProjection(this.host, workspace);

    return conversationState(this.host.harness, session, conversationId, view, commands);
  }

  snapshot(conversationId: string): Promise<Result<Snapshot>> {
    return this.useConversation(conversationId, async (conversation) => {
      const watch = await conversation.watch(BG, STREAM_WINDOW);

      try {
        return success((await this.state(conversationId, watch.value, await this.workspaceState())).snapshot());
      } finally {
        await watch.stop();
      }
    });
  }

  /** The conversation's event stream, resumed after the entry `after` names when it can be. */
  events(conversationId: string, after?: string): Promise<Result<Response>> {
    const source = {
      read: (view: ConversationView, workspace: WorkspaceState) => this.state(conversationId, view, workspace),
      workspace: () => this.workspaceState(),
    };

    return this.useConversation(conversationId, async (conversation) =>
      success(events(conversation, source, this.streams, after, this.host.env.SSE_HEARTBEAT_MS)),
    );
  }

  /** Starts Pi's summary under the lock, so no rewind lands in between; clients follow it in `Session.compaction`. */
  compact(conversationId: string, { instructions }: CompactRequest) {
    return this.useConversation(conversationId, () =>
      this.held(async () => {
        const inactive = this.inactive(conversationId);

        if (inactive) return inactive;
        // A stop in the middle of the summary: the next start opens the chat, and Pi goes on with it.
        this.store.setAwake(true);

        return startCompaction(this.host.harness, conversationId, instructions);
      }),
    );
  }

  /** Going back: under the lock, so no message is admitted between the idle check and the move. */
  rewind(conversationId: string, request: RewindRequest) {
    return this.useConversation(conversationId, async () => {
      const workspace = await this.workspaceState();

      const result = await this.held(async () =>
        rewind(this.host, await sessionProjection(this.host, workspace), conversationId, request),
      );

      this.publish();

      return result;
    });
  }

  /** The user's answer to ask_user_question, delivered through the normal message path, which resumes the sandbox. */
  answerQuestion(questionId: string, answer: AnswerQuestionRequest) {
    return this.use(() => answerQuestion(this.followUps, questionId, answer));
  }

  /** The user's answer to request_network_secret. The value goes to the environment, never into the session. */
  answerSecretRequest(requestId: string, answer: AnswerSecretRequest) {
    return this.use(() => answerSecretRequest(this.followUps, requestId, answer));
  }

  /**
   * Admission of an answer or a secret request's outcome through the normal message path. False means try again later.
   * It goes to the active conversation, the only one that runs; a retry goes where its admission began, so it is never
   * lost to a conflict or delivered twice.
   */
  private async deliverFollowUp(request: SubmitMessageRequest): Promise<boolean> {
    const admitted = this.store.message(request.operationId);
    const conversationId = admitted?.receipt.conversationId ?? this.store.requireSession().runtime.conversationId;

    return (await this.admit(conversationId, request, true)).ok;
  }

  /** The app's output reads and stops of background commands. */
  background(action: BackgroundAction) {
    return this.use(() => backgroundRequest(this.host, action, () => this.publish()));
  }

  sandboxRead(read: SandboxRead) {
    return this.use(() => sandboxRead(this.host, read));
  }

  receipt(operationId: string) {
    return this.use(() => messageReceipt(this.host, operationId));
  }

  /** Renames, archives or unarchives the session, or picks its model; repeating a change changes nothing. */
  update({ title, model, archived }: UpdateSessionRequest & { archived?: boolean }): Promise<Result<Session>> {
    return this.use(async () => {
      if (model && !fitsModel(model)) return failure('invalid_request');

      // Under the lock deletion takes, so it never lands between the read and the write.
      const updated = await this.held(async () => {
        this.store.changeSession({ title, archived });

        if (model) await changeModel(this.host, model);

        return success(null);
      });

      if (!updated.ok) return updated;
      this.publish();

      return success(await this.view());
    });
  }
}
