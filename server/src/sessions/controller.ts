import {
  type CancelRunRequest,
  type CancelRunResponse,
  OperationId,
  type OperationReceipt,
  type PageQuery,
  type RewindRequest,
  type Session,
  type Snapshot,
  type SubmitMessageRequest,
  type UpdateSessionRequest,
} from '@cloud-swe/protocol';
import type { AnswerSecretRequest } from '@cloud-swe/protocol/environments';
import type { AnswerQuestionRequest } from '@cloud-swe/protocol/interaction';

import { refusedChoice } from '../account/models.ts';
import { carryOutStops, commandOutput, stopCommand } from '../commands/background-requests.ts';
import { reconcileCommands } from '../commands/interrupt.ts';
import { hasEnvironment } from '../environments/environments.ts';
import { answerSecretRequest, secretRequests } from '../environments/secret-requests.ts';
import { pushKeys, syncSandbox } from '../environments/sync.ts';
import { type SandboxRead, sandboxRead } from '../files/sandbox-reads.ts';
import { firstClone } from '../git/clone.ts';
import { bringCommits, leftOut } from '../git/handover.ts';
import { dropWorktree, makeWorktree } from '../git/worktree.ts';
import type { FollowUpHost } from '../harness/follow-ups.ts';
import { asRead, isPersons, PERSON, type Sender } from '../harness/said.ts';
import type { Worktree } from '../harness/session-store.ts';
import type { RunModel } from '../harness/store.ts';
import {
  arriving,
  closeTask,
  type Delivery,
  dropMessages,
  heldReports,
  isHeld,
  type NewTask,
  release,
  thread,
} from '../harness/threads.ts';
import { sandboxState } from '../harness/tool-host.ts';
import { waitAtMost } from '../lib/concurrency.ts';
import { failure, logFault, type Result, success } from '../lib/errors.ts';
import { rowId } from '../lib/ids.ts';
import { Job } from '../lib/job.ts';
import type { Sandbox } from '../sandboxes/index.ts';
import type { WorkspaceState } from '../sandboxes/provider.ts';
import { releaseSession, type SessionCreation, sessionCreation } from '../sandboxes/store.ts';
import { answerQuestion, questions } from '../tools/questions.ts';
import { admitCancellation, dismissWork, executeCancellation } from './cancellation.ts';
import { setUpSession } from './create.ts';
import type { ConversationSource } from './events.ts';
import { keepAlive } from './keep-alive.ts';
import { admitMessage, isShut, repeatedMessage } from './messages.ts';
import { changeModel, readyProvider } from './pi-models.ts';
import { saveActivity, sessionProjection } from './projection.ts';
import { rewind } from './rewind.ts';
import { isWorking } from './run-state.ts';
import { type SessionDeps, type SessionHost, sessionHost } from './session-host.ts';
import { writeTitle } from './title.ts';
import { conversationState, history, TranscriptWindow } from './transcript.ts';
import { readyWorkspace } from './workspace-ready.ts';

// Admission waits this long for orphans to stop, so a sandbox outage cannot hold a request open. One that is still open
// keeps blocking admission, and the reconciler tries it again.
const RECONCILE_BEFORE_ADMISSION_MS = 10_000;

// Closing waits this long for a running step or tool, which a sandbox outage can hold up.
const CLOSE_WITHIN_MS = 10_000;

/**
 * One application session. Only its active conversation takes messages and cancellations; any can be read.
 * Whatever a request waits for comes before the one synchronous write that decides it, so no two requests can disagree
 * about the session.
 */
export class SessionController {
  private readonly host: SessionHost;
  private readonly store: SessionHost['store'];
  private readonly sessions: SessionDeps['sessions'];
  // Ends what clients follow here, and a wait for room.
  private readonly closing = new AbortController();

  private readonly keepAlive: Job;
  private readonly delivery: Job;
  private readonly arrivals: Job;
  private readonly handover: Job;

  private readonly followUps: FollowUpHost;

  constructor(deps: SessionDeps, id: string) {
    const { env } = deps;
    const changed = () => this.publish();
    this.host = sessionHost(deps, id, changed, () => this.keepAlive.watch());
    this.store = this.host.store;
    this.sessions = deps.sessions;
    const { host, store } = this;

    this.followUps = {
      store,
      deliver: (request, sender) => this.deliverFollowUp(request, sender),
      armDelivery: () => this.takeWaiting(),
      changed,
    };

    this.keepAlive = new Job({
      name: 'keep-alive',
      step: () => keepAlive(host, changed, this.closing.signal),
      everyMs: env.KEEPALIVE_INTERVAL_SECONDS * 1000,
      firstAfterMs: 0,
    });

    // Delivers server-written follow-ups (answers, secret request outcomes) until each is admitted. Delivery is refused
    // while the session is settling or has no model, and can fail when a deleted sandbox can't be replaced.
    this.delivery = new Job({
      name: 'follow-up-delivery',
      step: async () => {
        if (store.session()?.settledAt) return false;
        const owed = [await questions.deliverAll(this.followUps), await secretRequests.deliverAll(this.followUps)];

        return owed.some(Boolean);
      },
      everyMs: env.DELIVERY_INTERVAL_MS,
    });

    this.arrivals = new Job({
      name: 'thread-delivery',
      step: () => this.takeArrivals(),
      everyMs: env.DELIVERY_INTERVAL_MS,
      firstAfterMs: 0,
    });

    // Beside the arrivals, which other chats' messages would otherwise wait for.
    this.handover = new Job({
      name: 'commit-handover',
      step: () => this.takeCommits(),
      everyMs: env.DELIVERY_INTERVAL_MS,
      firstAfterMs: 0,
    });
  }

  /** Goes on with the work a stopped server left: runs, open commands and what is on its way to the session. */
  resume() {
    this.host.runner.wake();
    this.keepAlive.watch();
    this.host.reconciler.watch();
    this.takeWaiting();
    this.handover.watch();
    void this.carryOutStops();
    this.publish();
  }

  /** Goes on with what is on its way to the session. A settled one takes nothing in, so it is looked for again after that. */
  private takeWaiting() {
    this.delivery.watch();
    this.arrivals.watch();
  }

  /** Gives the session's sandbox the keys that changed. Returns whether to try again. */
  pushKeys(): Promise<boolean> {
    return pushKeys(this.host);
  }

  /** Stops the session's work, which goes on after the next start. */
  async close(): Promise<void> {
    this.closing.abort();
    const jobs = [this.host.reconciler, this.keepAlive, this.delivery, this.arrivals, this.handover];

    await waitAtMost(CLOSE_WITHIN_MS, () => Promise.all([...jobs.map((job) => job.stop()), this.host.runner.close()]));
  }

  /** Whether the session works, or will again without anyone writing to it. */
  get isWorking(): boolean {
    return isWorking(this.host, this.store.requireSession().conversationId);
  }

  /** Deletes the session's row, so every request answers 404 from then on, and passes its sandboxes to the sweep. */
  deleteRow() {
    releaseSession(this.store.db, this.store.id);
    this.store.deleteSession();
  }

  /** Stops what a deleted session still does, and deletes its images. */
  async clear(): Promise<void> {
    await this.close();
    await this.host.attachments.removeAll();
  }

  /** Runs one request. A session deleted before or during it is that request's 404. */
  private async use<T>(work: () => Result<T> | Promise<Result<T>>): Promise<Result<T>> {
    try {
      return this.store.session() ? await work() : failure('session_not_found');
    } catch (error) {
      if (this.store.session()) throw error;

      return failure('session_not_found');
    }
  }

  /** As `use`, for a request about one conversation. */
  private useConversation<T>(
    id: string,
    work: (conversation: number, model: RunModel) => Result<T> | Promise<Result<T>>,
  ): Promise<Result<T>> {
    return this.use(() => {
      const row = rowId(id);
      const conversation = row === undefined ? undefined : this.host.transcript.conversation(row);

      return conversation ? work(conversation.id, conversation.model) : failure('conversation_not_found');
    });
  }

  /** Something a client sees may have changed: the list row is brought up to date, and whoever follows it looks again. */
  publish() {
    try {
      if (this.store.session()) saveActivity(this.host);
    } catch (error) {
      logFault('Session list row not saved', error, { chat: this.store.id });
    }

    this.host.live.changed();
  }

  /** The one part of the public session that may ask the sandbox's provider. */
  private async workspaceState(): Promise<WorkspaceState> {
    return sandboxState(this.host).catch((): WorkspaceState => 'unreachable');
  }

  private async view(): Promise<Session> {
    return sessionProjection(this.host, await this.workspaceState());
  }

  /** Sets the session up from its creation, once. */
  async initialize(creation: SessionCreation): Promise<Result<Session>> {
    if (!sessionCreation(this.store.db, creation.sessionId)) return failure('session_not_found');

    if (!this.store.session()) setUpSession(this.host, creation);
    // In the background: the chat starts without its sandbox, and only what needs it waits.
    if (this.store.place()?.sessionId === creation.sessionId) this.host.workspaces.start(creation);

    return this.session();
  }

  /**
   * Sets up the session's new sandbox before anything else uses it: it has its environment and the clone
   * of its repository.
   */
  async prepareSandbox({ request: { repo } }: SessionCreation, sandbox: Sandbox): Promise<void> {
    await syncSandbox(this.host, sandbox);

    if (repo) await firstClone(this.host, sandbox, repo, this.closing.signal);
  }

  /** Makes the worktree that a subagent of this session works in. */
  makeWorktree(task: NewTask): Promise<Worktree> {
    return makeWorktree(this.host, task);
  }

  dropWorktree(worktree: Worktree): Promise<void> {
    return dropWorktree(this.host, worktree);
  }

  /** What a subagent that begins at this session's last commit doesn't have. */
  leftOut(signal: AbortSignal): Promise<string | undefined> {
    return leftOut(this.host, signal);
  }

  session(): Promise<Result<Session>> {
    return this.use(async () => success(await this.view()));
  }

  submitMessage(conversationId: string, request: SubmitMessageRequest): Promise<Result<OperationReceipt>> {
    return this.useConversation(conversationId, (conversation, model) =>
      this.admit(conversation, model, request, PERSON),
    );
  }

  private async admit(
    conversation: number,
    model: RunModel,
    request: SubmitMessageRequest,
    sender: Sender,
    delivery?: Delivery,
  ): Promise<Result<OperationReceipt>> {
    const { host, store } = this;
    // A retry of an admitted message gets its receipt and never starts, pays for or replaces a sandbox; nor does a new
    // message the session would refuse for its conversation, its model or an operation ID another request took.
    const repeated = repeatedMessage(host, conversation, request);

    if (repeated) return repeated;
    if (store.requireSession().conversationId !== conversation) return failure('conversation_not_active');
    if (isShut(host, sender)) return failure('session_not_idle');
    const provider = await readyProvider(host.models, model);

    if (!provider.ok) return provider;
    // From here, so the trace of a run has the wait for its sandbox in it. One already going on keeps its own. What the
    // server delivers is tried again until it is taken, and is traced once it runs.
    const traced = isPersons(sender) && host.trace.beginRun(model, asRead({ ...sender, text: request.text }));
    let admitted = false;

    try {
      const refused = await readyWorkspace(host);

      if (refused) return refused;
      await waitAtMost(RECONCILE_BEFORE_ADMISSION_MS, () => reconcileCommands(host));
      const result = admitMessage(host, conversation, request, sender, delivery);

      if (!result.ok) return result;
      const { receipt, replay } = result.value;

      if (replay) return success(receipt);
      admitted = true;
      host.runner.wake();
      if (isPersons(sender)) this.takeWaiting();
      // Each new user message tries once while the title is provisional, beside the run and never in its way.
      if (isPersons(sender)) void writeTitle({ ...host, provider: provider.value, changed: () => this.publish() });

      return success(receipt);
    } finally {
      if (traced && !admitted) host.trace.endRun('refused');
      // Also after a refusal: a new sandbox may have been made for the message, and the first step sets its deadline.
      this.keepAlive.watch();
      this.publish();
    }
  }

  cancelRun(conversationId: string, request: CancelRunRequest): Promise<Result<CancelRunResponse>> {
    return this.useConversation(conversationId, async (conversation) => {
      const admitted = admitCancellation(this.host, conversation, request);

      if (!admitted.ok) return admitted;
      this.publish();

      try {
        return await executeCancellation(this.host, conversation, admitted.value);
      } finally {
        this.publish();
      }
    });
  }

  history(conversationId: string, query: PageQuery): Promise<Result<Snapshot['history']>> {
    return this.useConversation(conversationId, (conversation) => history(this.host, conversation, query));
  }

  /** Reads the conversation as it is now, each time it is called. */
  private reader(conversation: number) {
    const { host } = this;
    const window = new TranscriptWindow(host.transcript, conversation);

    return (workspace: WorkspaceState) =>
      conversationState(host, sessionProjection(host, workspace), conversation, window.read());
  }

  /** What a client that follows the conversation is told from. */
  follow(conversationId: string): Promise<Result<ConversationSource>> {
    return this.useConversation(conversationId, (conversation) =>
      success({
        read: this.reader(conversation),
        workspace: () => this.workspaceState(),
        waitsForRoom: () => this.host.workspaces.waitOf(this.store.place()?.workspaceId ?? '') !== undefined,
        subscribe: (listener: () => void) => this.host.live.subscribe(listener),
        closed: this.closing.signal,
      }),
    );
  }

  rewind(conversationId: string, request: RewindRequest) {
    return this.useConversation(conversationId, (conversation) => {
      const result = rewind(this.host, conversation, request);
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
   * It goes to the active conversation, the only one that runs; a retry goes where it was admitted, so it is never lost
   * to a conflict or delivered twice.
   */
  private async deliverFollowUp(request: SubmitMessageRequest, sender: Sender): Promise<boolean> {
    const { store, inputs, transcript } = this.host;
    const conversation = inputs.find(request.operationId)?.conversationId ?? store.requireSession().conversationId;

    return (await this.admit(conversation, transcript.requireConversation(conversation).model, request, sender)).ok;
  }

  /** Another chat sent the session something, or a subagent its report. */
  arrived() {
    this.arrivals.watch();
    this.handover.watch();
  }

  /** Brings the commits of the subagents whose reports wait for that, and lets each report go. */
  private async takeCommits(): Promise<boolean> {
    const { host } = this;
    const { db, id } = this.store;

    for (const report of heldReports(db, id)) {
      const came = await bringCommits(host, report.from, {
        isWanted: () => isHeld(db, report.id),
        stopped: this.closing.signal,
      });

      release(db, report.id, came);
      this.arrivals.watch();
    }

    return false;
  }

  /** Takes in what other chats sent, in order. Returns whether something is left, such as a report a call waits for. */
  private async takeArrivals(): Promise<boolean> {
    const { store, transcript } = this.host;
    let isLeft = false;
    if (store.requireSession().settledAt) return false;

    for (const delivery of arriving(store.db, store.id)) {
      if (delivery.isAwaited) {
        isLeft = true;
        continue;
      }

      const { conversationId } = store.requireSession();
      const { model } = transcript.requireConversation(conversationId);
      const { operationId, mode, said } = delivery;
      const request = { operationId, mode, text: said.text };

      if (!(await this.admit(conversationId, model, request, said, delivery)).ok) return true;
    }

    return isLeft;
  }

  /** Stops the session as a subagent, for its parent, which hears no more of the task. Called inside a transaction. */
  stopTask() {
    const { host } = this;
    const { store, inputs } = host;
    const task = thread(store.db, store.id);

    if (!task) return;
    closeTask(store.db, task);
    const { conversationId } = store.requireSession();
    const [first] = inputs.running(conversationId);

    if (!first) {
      dismissWork(host);
      queueMicrotask(() => void this.carryOutStops());

      return;
    }

    const request = { operationId: OperationId.parse(crypto.randomUUID()), runId: first.runId };
    const admitted = admitCancellation(host, conversationId, request, 'parent');

    // Once the transaction is over. A restart in between ends the run as well: the cancellation is saved.
    if (admitted.ok)
      queueMicrotask(
        () => void executeCancellation(host, conversationId, admitted.value).finally(() => this.publish()),
      );
  }

  private carryOutStops() {
    return carryOutStops(this.host, () => this.publish());
  }

  backgroundOutput(commandId: string, offset: number) {
    return this.use(() => commandOutput(this.host, commandId, offset, () => this.publish()));
  }

  stopBackground(commandId: string) {
    return this.use(() => stopCommand(this.host, commandId, () => this.publish()));
  }

  sandboxRead(read: SandboxRead) {
    return this.use(() => sandboxRead(this.host, read));
  }

  /**
   * Renames, settles or unsettles the session, or picks its model or its environment; repeating a change changes nothing.
   */
  update({
    title,
    model,
    environment,
    settled,
  }: UpdateSessionRequest & { settled?: boolean }): Promise<Result<Session>> {
    return this.use(async () => {
      const refused = model && refusedChoice(model);
      if (refused) return failure(refused);
      const { store, host } = this;
      if (environment && !hasEnvironment(store.db, environment)) return failure('unknown_environment');
      let others: string[] = [];

      const isChanged = store.transaction(() => {
        if (settled && this.isWorking) return false;
        store.changeSession({ title, settled });
        // A message from another agent would unsettle it.
        if (settled) dropMessages(store.db, store.id);
        if (model) changeModel(host, model);
        if (environment !== undefined) others = store.changeEnvironment(environment);

        return true;
      });

      if (!isChanged) return failure('session_not_idle');
      if (settled === false) this.takeWaiting();
      // The sandboxes get the keys at once, and lose the old ones, also with no command starting.
      if (environment !== undefined) store.db.environmentChanged();
      for (const id of others) this.sessions.changed(id);
      this.publish();

      return success(await this.view());
    });
  }
}
