import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  SimpleStreamOptions,
  ToolCall,
} from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import { isRetryableAssistantError, retryDelayMs } from '@earendil-works/pi-ai/utils/retry';
import { Cause, Clock, Effect, Fiber } from 'effect';

import { settled } from '../lib/concurrency.ts';
import { logEvent, logFault } from '../lib/errors.ts';
import type { SessionTrace } from '../telemetry.ts';
import { cachedSummaryRequest, isSummary, roomBeside, SUMMARY_TOKENS, summaryOf, summaryRequest } from './compactor.ts';
import { contextTokens, density, modelMessages, RESERVE_TOKENS, selectCut } from './context.ts';
import { type CopyPrep, CopyPreps, type CopyWatcher } from './copy-prep.ts';
import {
  type CallRef,
  type CompactionReason,
  type Entry,
  isAssistant,
  isResult,
  type Notice,
  toolCalls,
  type ToolResult,
} from './entries.ts';
import { failureFromDetail } from './failures.ts';
import { cacheLifetime, foldsDue } from './fold.ts';
import type { Failure, Input, Inputs } from './inputs.ts';
import { keptWords } from './kept-words.ts';
import type { Live } from './live.ts';
import { asRead } from './said.ts';
import type { SessionStore } from './session-store.ts';
import type { Conversation, Transcript } from './store.ts';
import { thread, waitsFor } from './threads.ts';
import { abortedResult, cutOffResult, interruptedResult, runCall, type Tool, type ToolCallContext } from './tools.ts';
import { goOn, UNFINISHED } from './unfinished.ts';
import { keepWarm, type SentRequest } from './warming.ts';

// A provider that is overloaded is asked again for about 26 minutes: after 2 seconds, then twice as long each time, up to
// a minute. An answer starts the count again.
const MAX_RETRIES = 30;
const RETRY_WAIT = { baseDelayMs: 2000, maxAgentDelayMs: 60_000 };

/**
 * How much of the request before a provider may have to read again though nothing is wrong. Claude and GPT read again
 * only the few tokens behind its last message. Gemini reads its last 2,050 again, and all of it when fewer than 4,096
 * are left.
 */
export const readAgain = (api: Api) => (api === 'google-generative-ai' ? 2050 + 4096 : 1000);
/** How long the prompt was that this answers, as the provider counted it. */
const promptTokens = ({ usage: { input, cacheRead, cacheWrite } }: AssistantMessage) => input + cacheRead + cacheWrite;
/** Whether a model takes another effort in the middle of a chat. Elsewhere that changes how the request begins. */
const changesEffort = ({ compat }: Model<Api>) =>
  compat !== undefined && 'supportsMidConvoEffort' in compat && compat.supportsMidConvoEffort === true;
const answeredBy = (model: Model<Api>, { responseModel }: AssistantMessage) => responseModel ?? model.id;
// Thinking counts towards the output limit, and a summary needs little of it.
const SUMMARY_EFFORT = 'low';
const FAULT: Failure = { code: 'internal', message: 'The run ended because of an internal fault' };
const NO_MODEL: Failure = { code: 'internal', message: 'The configured model is not available' };

export type RunnerHost = {
  store: SessionStore;
  transcript: Transcript;
  inputs: Inputs;
  live: Live;
  models: Pick<Models, 'getModel' | 'streamSimple'>;
  tools: () => readonly Tool[];
  systemPrompt: string;
  /** What the model should know before its next answer and isn't told yet, given what it has. */
  notices: (conversation: number, context: readonly Entry[]) => Notice[];
  /** Reads again what the checkouts tell the agent, if that can be had soon. */
  learnAgain: () => Promise<void>;
  /** Moves the images in a result out of it, leaving a reference to each. */
  keepImages: (result: ToolResult) => Promise<ToolResult>;
  /** How many of the oldest images a request with these messages leaves out. */
  imagesLeftOut: (messages: readonly Message[], model: Model<Api>) => number;
  /** Starts preparing a copy's save early while streaming `delegate_task` with `isolation: 'sandbox'`. */
  prepareCopy?: () => CopyPrep | undefined;
  trace: SessionTrace;
  /** Called in the write that ends a run. */
  runEnded: () => void;
  /** The transcript, the run or its messages changed. */
  changed: () => void;
};

/** A request to the model, the conversation it was for, and the model that answered, which can be one it fell back to. */
type Sent = SentRequest & { conversation: number; answeredBy: string };
type OpenCall = { ref: CallRef; asked: ToolCall };

/** The run's conversation as the model has it, and the place in it of the first entry that a summary keeps. */
type Shortening = { entries: Entry[]; cut: number; reason: CompactionReason };

/**
 * Carries a session's active conversation on until nothing is left to do. What to do next is read from the database at
 * every step and nothing is remembered in between, so a restart, a stop and a new message all go on the same way.
 */
export class Runner {
  readonly #host: RunnerHost;
  readonly #fork: (work: Effect.Effect<void>) => Fiber.Fiber<void>;
  #loop: Fiber.Fiber<void> | undefined;
  // Keeps the prompt cache between two runs. It is no work: nothing waits for it, and all it saves is what it cost.
  #warming: Fiber.Fiber<void> | undefined;
  #closed = false;
  // The answers this process received. A call of any other was cut off by a restart.
  readonly #received = new Set<number>();
  // The last request that the provider answered, for as long as its prompt cache can be kept, and the conversation it was
  // for: once the person went back, the next one begins another way.
  #lastRequest: Sent | undefined;
  readonly #copyPreps = new CopyPreps();

  /** `fork` starts the loop, which a test does with a clock of its own. */
  constructor(host: RunnerHost, fork: (work: Effect.Effect<void>) => Fiber.Fiber<void> = Effect.runFork) {
    this.#host = host;
    this.#fork = fork;
  }

  /** Whether the model or a tool is at work, or waited for. */
  get active(): boolean {
    return this.#loop !== undefined;
  }

  /** Goes on with whatever there is to do. While the loop runs it finds new work by itself. */
  wake() {
    if (this.#closed || this.#loop) return;

    this.#loop = this.#fork(
      // It starts a moment later, when it is known here, so nothing it does can start a second one.
      Effect.yieldNow.pipe(
        Effect.andThen(this.#stopWarming()),
        Effect.andThen(this.#steps()),
        Effect.catchCause((cause) => Effect.sync(() => this.#broke(cause))),
      ),
    );
  }

  /** Carries out a saved cancellation: stops what is going on, waits until it has ended, and ends the run. */
  async cancel(): Promise<void> {
    await this.#stop();
    this.#endIfCancelled(this.#host.store.requireSession().conversationId);
    this.wake();
  }

  /** Stops for good. What was going on goes on after the next start. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#stop();
  }

  #stopWarming(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const warming = this.#warming;
      this.#warming = undefined;

      return warming ? Effect.uninterruptible(Fiber.interrupt(warming)) : Effect.void;
    });
  }

  async #stop() {
    const loop = this.#loop;
    if (loop) await Effect.runPromise(Fiber.interrupt(loop));
    if (this.#loop === loop) this.#loop = undefined;
    this.#copyPreps.releaseAll();
    await Effect.runPromise(this.#stopWarming());
  }

  #steps() {
    return Effect.gen({ self: this }, function* () {
      for (let work = this.#next(); work; work = this.#next()) yield* work;
      this.#loop = undefined;
      this.#warmWhileWaiting();
      this.#host.changed();
    });
  }

  /** A chat that a command or a subagent is to wake goes on by itself, so its prompt cache is kept until then. */
  #warmWhileWaiting() {
    const { store } = this.#host;
    const { conversationId } = store.requireSession();
    const isWaiting = () => store.session()?.conversationId === conversationId && !!waitsFor(store.db, store.id);

    if (isWaiting()) this.#warming = this.#fork(this.#keepWarm(conversationId, isWaiting));
  }

  /** Something here is broken, or the disk is. The run ends, rather than failing the same way for ever. */
  #broke(cause: Cause.Cause<unknown>) {
    const { store } = this.#host;
    if (Cause.hasInterruptsOnly(cause) || !store.session()) return;
    logFault('A run failed', Cause.squash(cause), { chat: store.id });
    this.#loop = undefined;
    this.#copyPreps.releaseAll();

    try {
      this.#fail(store.requireSession().conversationId, FAULT);
    } catch (error) {
      logFault('A broken run could not be ended', error, { chat: store.id });
    }

    // Nothing goes on, whatever became of the run, so nothing keeps the sandbox awake.
    try {
      store.setAwake(false);
    } catch (error) {
      logFault('A broken run still counts as awake', error, { chat: store.id });
    }
  }

  /** What to wait for next, after doing whatever takes no waiting. Undefined when there is nothing left to do. */
  #next(): Effect.Effect<void> | undefined {
    const { store, inputs, transcript } = this.#host;
    const conversation = transcript.requireConversation(store.requireSession().conversationId);
    // A restart may have come between the cancellation and the end of its run.
    this.#endIfCancelled(conversation.id);
    const [first] = inputs.running(conversation.id);

    if (!first) {
      this.#host.live.clear();
      store.setAwake(false);

      return undefined;
    }

    const calls = this.#openCalls(conversation.id, first);

    return calls.length > 0 ? this.#runCalls(conversation, first, calls) : this.#ask(conversation, first);
  }

  /** Ends the run if the person stopped it, keeping what it had written and what its calls had shown. */
  #endIfCancelled(conversation: number) {
    const { store, inputs, transcript, live } = this.#host;
    const running = inputs.running(conversation);
    const cancellation = store.currentCancellation(conversation);
    const covered = cancellation?.state === 'prepared' ? cancellation.messageOperationIds : [];
    const [first] = running;

    if (!first || !running.some(({ operationId }) => covered.includes(operationId))) return;

    store.transaction(() => {
      for (const { ref, asked } of this.#openCalls(conversation, first))
        transcript.append(conversation, {
          kind: 'tool_result',
          call: ref,
          result: abortedResult(asked.name, live.call(ref)?.output),
        });

      if (live.message && live.message.content.length > 0) {
        // A request that failed as it was stopped leaves the provider's own words here.
        const { errorMessage: _errorMessage, ...written } = live.message;
        const message: AssistantMessage = { ...written, stopReason: 'aborted' };
        transcript.append(conversation, { kind: 'assistant', message }, new Date(message.timestamp).toISOString());
      }

      inputs.settle(running, 'cancelled');
      // A stop by the person left none. One by the chat's parent leaves what the person has waiting here.
      inputs.placeNext(conversation);
      this.#host.runEnded();
    });

    live.clear();
    this.#copyPreps.releaseAll();
    this.#ended('aborted', first);
  }

  #ended(outcome: 'answer' | 'aborted' | 'model_error', first: Input | undefined, failure?: Failure) {
    this.#host.trace.endRun(outcome);

    if (first)
      logEvent(
        'Run ended',
        {
          chat: this.#host.store.id,
          run: first.runId,
          outcome,
          reason: failure?.code,
          ms: Date.now() - Date.parse(first.createdAt),
        },
        failure ? 'warn' : 'info',
      );
    this.#host.changed();
  }

  /** The run ends without an answer. Messages behind it stay, until the next one starts a run. */
  #fail(conversation: number, failure: Failure) {
    const { store, inputs, transcript, live } = this.#host;
    const running = inputs.running(conversation);
    const [first] = running;

    store.transaction(() => {
      // Only a fault leaves calls behind, and one without a result would wait for ever.
      for (const { ref, asked } of first ? this.#openCalls(conversation, first) : [])
        transcript.append(conversation, { kind: 'tool_result', call: ref, result: interruptedResult(asked.name) });
      inputs.settle(running, 'failed', failure);
      this.#host.runEnded();
    });

    live.clear();
    this.#ended('model_error', first, failure);
  }

  /** The calls of the run's newest answer that have no result yet. */
  #openCalls(conversation: number, first: Input): OpenCall[] {
    const { transcript } = this.#host;
    const answer = transcript.newest(conversation, 'assistant');

    // The newest answer may be an earlier run's, whose calls are nobody's business now.
    if (!answer || !isAssistant(answer) || answer.id < (first.placedEntryId ?? 0)) return [];
    if (answer.message.stopReason !== 'toolUse') return [];

    const results = new Set(
      transcript
        .entries(conversation, { after: answer.id })
        .flatMap((entry) => (isResult(entry) && entry.call.entryId === answer.id ? [entry.call.callId] : [])),
    );

    return toolCalls(answer.message)
      .filter(({ id }) => !results.has(id))
      .map((asked) => ({ ref: { entryId: answer.id, callId: asked.id }, asked }));
  }

  /**
   * Runs the calls side by side. Each result is saved as soon as its call ends. What the agent asks for after an edit
   * counts on it, a command most of all, so it waits for the edits before it. Those of one file keep their order by
   * themselves (`inFileTurn`).
   */
  #runCalls(conversation: Conversation, first: Input, calls: readonly OpenCall[]): Effect.Effect<void> {
    const { live, changed } = this.#host;
    const { id } = conversation;
    const tools = this.#host.tools();

    const edits: Promise<void>[] = [];

    const work = calls.map(({ ref, asked }) => {
      const tool = tools.find(({ name }) => name === asked.name);
      const isCutOff = !this.#received.has(ref.entryId) && tool?.replay !== 'safe';
      live.setCall({ ref, name: asked.name, arguments: asked.arguments });

      const call = { ref, asked, tool, isCutOff };

      if (tool?.changesFiles) {
        const { promise, resolve } = Promise.withResolvers<void>();
        edits.push(promise);

        return settled((signal) => this.#runCall(id, first, call, signal).finally(resolve));
      }

      const before = [...edits];

      return settled(async (signal) => {
        await Promise.all(before);
        // Stopped meanwhile, so it never begins.
        if (!signal.aborted) await this.#runCall(id, first, call, signal);
      });
    });

    changed();

    // Whatever ends the calls ends the warming with them.
    return Effect.raceFirst(
      Effect.all(work, { concurrency: 'unbounded', discard: true }),
      Effect.andThen(this.#keepWarm(id), Effect.never),
    ).pipe(Effect.ensuring(Effect.sync(() => this.#copyPreps.releaseEntry(calls[0]?.ref.entryId))));
  }

  /** Keeps the conversation's prompt cache alive for the next request, for as long as `isWaiting` says that one comes. */
  #keepWarm(id: number, isWaiting = () => true): Effect.Effect<void> {
    const { models, transcript } = this.#host;
    const request = this.#lastRequest;

    if (request?.conversation !== id) return Effect.void;

    return keepWarm(request, {
      send: async ({ model, context }, options) => {
        const answer = await models.streamSimple(model, context, options).result();
        this.#checkCache(request, answer);
        // It is no part of the conversation, but it is paid for.
        transcript.addUsage(answer.usage);

        return answer;
      },
      isCurrent: () => {
        if (!isWaiting()) return false;
        const { provider, id: model, effort } = transcript.requireConversation(id).model;

        return (
          provider === request.model.provider && model === request.model.id && effort === request.options.reasoning
        );
      },
    });
  }

  async #runCall(
    conversationId: number,
    { operationId, runId }: Input,
    { ref, asked, tool, isCutOff }: OpenCall & { tool: Tool | undefined; isCutOff: boolean },
    signal: AbortSignal,
  ) {
    const { transcript, live, trace, keepImages, changed, store } = this.#host;

    const progress: ToolCallContext['progress'] = (update) => {
      const shown = live.call(ref);
      if (shown) live.setCall({ ...shown, ...update });
    };

    trace.toolStarted(ref, asked.name, asked.arguments);

    const result = isCutOff
      ? interruptedResult(asked.name, await tool?.cutOff?.(ref))
      : await keepImages(await runCall(tool, asked, { ref, conversationId, runId, operationId, signal, progress }));

    trace.toolEnded(ref, result);

    // Stopped before it was done: whoever stopped it says what becomes of the call. What it did finish still counts.
    if (signal.aborted && result.isError) return;

    store.transaction(() => void transcript.append(conversationId, { kind: 'tool_result', call: ref, result }));
    live.removeCall(ref);
    changed();
  }

  /** Waits until a failed request is due again, and then lets the loop go on. Undefined when there is nothing to wait for. */
  #retryWait(first: Input): Effect.Effect<void> | undefined {
    const { at, count } = first.retry;

    if (at === null) return undefined;

    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Effect.sleep(Math.max(0, Date.parse(at) - now))),
      Effect.andThen(
        Effect.sync(() => {
          this.#host.inputs.setRetry(first, count);
          this.#host.changed();
        }),
      ),
    );
  }

  /** Plans another try of a request that failed for now, if it may have one. */
  #retryLater(first: Input, message: AssistantMessage, now: number): boolean {
    if (!isRetryableAssistantError(message) || first.retry.count >= MAX_RETRIES) return false;
    const count = first.retry.count + 1;
    // Up to a tenth less, so that chats that failed together don't come back together.
    const wait = retryDelayMs(RETRY_WAIT, count) * (1 - Math.random() / 10);

    this.#host.inputs.setRetry(first, count, {
      at: new Date(now + wait).toISOString(),
      error: failureFromDetail(message.errorMessage),
    });
    this.#host.changed();

    return true;
  }

  /**
   * What the next answer is asked over, with the steers and the notices that are due, and old output folded. Or, when a
   * summary has to come first, what it is made of. Then nothing is folded: the summary reads the chat as the provider has
   * it cached.
   */
  #context(conversation: number, model: Model<Api>, now: number): Entry[] | Shortening {
    const { store, inputs, transcript, notices } = this.#host;
    const most = model.contextWindow - RESERVE_TOKENS;

    return store.transaction(() => {
      inputs.placeSteers(conversation);
      const context = transcript.context(conversation);
      const added = notices(conversation, context).map((notice) =>
        transcript.append(conversation, { kind: 'notice', notice }),
      );

      const entries = [...context, ...added];
      const isTooLong = contextTokens(entries, transcript.foldedAt(conversation)) > most;

      const folds = foldsDue(entries, {
        model,
        now,
        warmedAt: this.#lastRequest?.usedAt ?? 0,
        // It would be summarized otherwise.
        isCold: isTooLong,
        replacedAfter: store.requireSession().workspace.after,
      });

      const texts = new Map(folds.map(({ id, text }) => [id, text]));
      const folded = entries.map((entry) => (texts.has(entry.id) ? { ...entry, folded: texts.get(entry.id) } : entry));

      // A summary that didn't help enough is not followed by another.
      const isShortened = transcript.newest(conversation, 'user', 'assistant', 'compaction')?.kind === 'compaction';
      // The provider counted the chat before it was folded. What is left is estimated, and as much too low as before.
      const isStillTooLong = folds.length > 0 ? contextTokens(folded, Infinity) * density(entries) > most : isTooLong;

      const cut = isStillTooLong && !isShortened ? selectCut(entries) : undefined;

      if (cut !== undefined) return { entries, cut, reason: 'threshold' };
      if (folds.length > 0) {
        transcript.fold(conversation, folds);
        // The next request begins another way.
        this.#lastRequest = undefined;
      }

      return folded;
    });
  }

  /** Asks the model for the run's next answer, once a failed request is due again. */
  #ask(conversation: Conversation, first: Input): Effect.Effect<void> | undefined {
    const waiting = this.#retryWait(first);

    if (waiting) return waiting;
    const model = this.#host.models.getModel(conversation.model.provider, conversation.model.id);

    if (!model) {
      this.#fail(conversation.id, NO_MODEL);

      return this.#next();
    }

    return Clock.currentTimeMillis.pipe(Effect.flatMap((now) => this.#request(conversation, first, model, now)));
  }

  /** Sends the request, unless the conversation needs a summary first. */
  #request(conversation: Conversation, first: Input, model: Model<Api>, now: number): Effect.Effect<void> {
    const { store, transcript, models, trace, live } = this.#host;
    const entries = this.#context(conversation.id, model, now);

    if (!Array.isArray(entries)) return this.#summarize(conversation, first, model, entries);

    trace.beginRun(conversation.model, asRead(first));

    const context = {
      systemPrompt: this.#host.systemPrompt,
      messages: modelMessages(entries),
      tools: this.#host
        .tools()
        .filter(({ isRare }) => !isRare)
        .map(({ name, description, parameters }) => ({ name, description, parameters })),
    };

    const options = { sessionId: store.id, reasoning: conversation.model.effort, maxRetries: 0 };
    const copyPrep = this.#copyPreps.watch(this.#host.prepareCopy);

    const answer = settled(async (signal) => {
      const stream = models.streamSimple(model, context, { ...options, signal });

      // What was written so far stays there when the request is stopped, for whoever stopped it.
      for await (const event of stream) {
        if ('partial' in event && !signal.aborted) {
          live.setMessage(event.partial);
          copyPrep.inspect(event.partial);
        }
      }

      const message = await stream.result();
      // Stopped, it is paid for all the same. One that wrote something counts when the stop keeps it.
      if (signal.aborted && (this.#closed || !live.message?.content.length)) transcript.addUsage(message.usage);

      return message;
    });

    return Effect.zip(answer, Clock.currentTimeMillis).pipe(
      Effect.flatMap(([message, answeredAt]) => {
        live.setMessage(undefined);

        // A provider that refused the request may never have read it.
        if (message.stopReason !== 'error') {
          const request = { conversation: conversation.id, model, context, options, sentAt: now };
          this.#checkCache(request, message, first.runId);
          this.#lastRequest = {
            ...request,
            usedAt: now,
            promptTokens: promptTokens(message),
            answeredBy: answeredBy(model, message),
          };
        }

        const shortening = isContextOverflow(message) ? this.#shortening(conversation.id) : undefined;

        if (!shortening) return Effect.sync(() => this.#keepAnswer(conversation, first, message, answeredAt, copyPrep));
        copyPrep.release();
        transcript.addUsage(message.usage);

        return this.#summarize(conversation, first, model, shortening);
      }),
      Effect.ensuring(Effect.sync(copyPrep.release)),
    );
  }

  /** Saves an answer, and ends the run when it calls no tool, unless the model has to be asked to go on. */
  #keepAnswer(
    { id: conversation }: Conversation,
    first: Input,
    message: AssistantMessage,
    now: number,
    copyPrep: CopyWatcher,
  ) {
    const { store, inputs, transcript, changed } = this.#host;

    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      copyPrep.release();
      transcript.addUsage(message.usage);

      if (!isContextOverflow(message) && this.#retryLater(first, message, now)) return undefined;

      return this.#fail(conversation, failureFromDetail(message.errorMessage));
    }

    const calls = toolCalls(message);
    const isCut = message.stopReason === 'length';
    const isLast = calls.length === 0 || !(isCut || message.stopReason === 'toolUse');
    const next = goOn(message, {
      run: () => transcript.entries(conversation, { after: (first.placedEntryId ?? 1) - 1 }),
      owesReport: thread(store.db, store.id)?.owesReport ?? false,
    });
    const isFinal = next === 'give up' || (isLast && next === undefined);
    let savedEntryId: number | undefined;

    store.transaction(() => {
      if (first.retry.count > 0) inputs.setRetry(first, 0);

      if (message.content.length > 0) {
        const startedAt = new Date(message.timestamp).toISOString();
        const entryId = transcript.append(conversation, { kind: 'assistant', message }, startedAt).id;
        savedEntryId = entryId;
        this.#received.add(entryId);

        // The arguments of a call may be incomplete when the answer was cut, so none of them runs.
        if (isCut)
          for (const { id, name } of calls)
            transcript.append(conversation, {
              kind: 'tool_result',
              call: { entryId, callId: id },
              result: cutOffResult(name),
            });
      } else {
        transcript.addUsage(message.usage);
      }

      if (next && next !== 'give up') transcript.append(conversation, { kind: 'notice', notice: next });
      if (!isFinal) return;

      if (next === 'give up') inputs.settle(inputs.running(conversation), 'failed', UNFINISHED);
      else {
        inputs.settle(inputs.running(conversation), 'done');
        inputs.placeNext(conversation);
      }

      this.#host.runEnded();
    });

    copyPrep.settle(savedEntryId, message.stopReason, calls);

    if (isFinal && next === 'give up') return this.#ended('model_error', first, UNFINISHED);
    if (isFinal) return this.#ended('answer', first);

    return changed();
  }

  /**
   * What a summary can still take out for a request the model refused as too long. Nothing when the last one was for the
   * same, and nothing came after it.
   */
  #shortening(conversation: number): Shortening | undefined {
    const { transcript } = this.#host;
    const last = transcript.newest(conversation, 'user', 'assistant', 'compaction');

    if (last?.kind === 'compaction' && last.compaction.reason === 'overflow') return undefined;
    const entries = transcript.context(conversation);
    const cut = selectCut(entries);

    return cut === undefined ? undefined : { entries, cut, reason: 'overflow' };
  }

  /** The last request, if the provider should still have it in its cache for one to this model with this effort. */
  #cached(model: Model<Api>, effort: SimpleStreamOptions['reasoning'], now: number) {
    const last = this.#lastRequest;

    if (!last || last.promptTokens === 0) return undefined;
    if (last.model.provider !== model.provider || last.model.id !== model.id) return undefined;
    if (now - last.usedAt > cacheLifetime(model.api)) return undefined;

    return last.options.reasoning === effort || changesEffort(model) ? last : undefined;
  }

  /** Logs that the provider read less from its cache than it should have, unless this request had to begin another way. */
  #checkCache(
    { conversation, model, context, options, sentAt }: Omit<Sent, 'usedAt' | 'promptTokens' | 'answeredBy'>,
    answer: AssistantMessage,
    run?: string,
  ) {
    const { store, imagesLeftOut } = this.#host;
    const last = this.#cached(model, options.reasoning, sentAt);
    const cached = answer.usage.cacheRead;

    // One that was stopped or failed may come without a count.
    if (!last || answer.stopReason === 'error' || promptTokens(answer) === 0) return;
    // Once the person went back, the chat goes on from an earlier place.
    if (last.conversation !== conversation || last.answeredBy !== answeredBy(model, answer)) return;
    if (last.promptTokens - cached <= readAgain(model.api)) return;
    if (imagesLeftOut(last.context.messages, model) !== imagesLeftOut(context.messages, model)) return;

    logEvent(
      'Prompt cache lost',
      { chat: store.id, run, model: last.answeredBy, expected: last.promptTokens, cached },
      'warn',
    );
  }

  /**
   * The request for a summary that the provider reads from its cache, if it still has the chat there, and its effort: a low
   * one, or the chat's own where another would have the whole chat read anew.
   */
  #cachedSummary(model: Model<Api>, { entries, reason }: Shortening, now: number) {
    const reasoning = changesEffort(model) ? SUMMARY_EFFORT : this.#lastRequest?.options.reasoning;
    const last = reason === 'overflow' ? undefined : this.#cached(model, reasoning, now);
    const context = last && cachedSummaryRequest(last.context, entries);

    return context && { context, reasoning };
  }

  /**
   * Puts a summary in place of the older part of the conversation, as a step of the run: only a run asks for one, and it
   * takes no other step meanwhile. One that a restart cuts off is asked for again by the step after it.
   */
  #summarize(
    { id: conversation }: Conversation,
    first: Input,
    model: Model<Api>,
    shortening: Shortening,
  ): Effect.Effect<void> {
    const { inputs, transcript, models, store, live, learnAgain, changed } = this.#host;
    const { entries, cut, reason } = shortening;
    const firstKept = entries[cut]?.id;

    if (firstKept === undefined) throw new Error('A summary has to keep something');
    const room = (model.contextWindow - RESERVE_TOKENS) / density(entries);
    const { parent = null } = thread(store.db, store.id) ?? {};

    const options = { sessionId: store.id, reasoning: SUMMARY_EFFORT, maxRetries: 0 } as const;

    const ask = (now: number) =>
      settled(async (signal) => {
        const send = async (context: Context, more: SimpleStreamOptions) => {
          const message = await models.streamSimple(model, context, { ...options, ...more, signal }).result();
          if (signal.aborted) transcript.addUsage(message.usage);

          return message;
        };

        const cached = this.#cachedSummary(model, shortening, now);

        if (cached) {
          const { context, reasoning } = cached;
          const message = await send(context, {
            reasoning,
            maxTokens: reasoning === SUMMARY_EFFORT ? SUMMARY_TOKENS.low : SUMMARY_TOKENS.own,
          });
          const sent = { conversation, model, context, options: { ...options, reasoning }, sentAt: now };
          this.#checkCache(sent, message, first.runId);

          if (signal.aborted || isSummary(message) || isRetryableAssistantError(message)) return message;
          // It went on with the work, wrote too much or nothing, or was refused as too long, which costs nothing.
          transcript.addUsage(message.usage);
        }

        return send(summaryRequest(entries.slice(0, cut), room), { cacheRetention: 'none' });
      });

    live.isSummarizing = true;
    changed();
    const answer = Clock.currentTimeMillis.pipe(
      Effect.flatMap(ask),
      // The request after the summary tells the agent all of it anew.
      Effect.zip(Effect.promise(learnAgain), { concurrent: true }),
    );

    return Effect.zipWith(answer, Clock.currentTimeMillis, ([message], now) => {
      const summary = summaryOf(message);
      live.isSummarizing = false;

      if (summary === undefined) {
        transcript.addUsage(message.usage);
        if (!this.#retryLater(first, message, now)) this.#fail(conversation, failureFromDetail(message.errorMessage));

        return;
      }

      store.transaction(() => {
        const replaced = transcript.entries(conversation, { before: firstKept });
        const told = keptWords(replaced, parent, roomBeside(summary, entries, cut, room));
        const compaction = { summary, ...(told !== undefined && { told }), firstKept, reason };
        transcript.append(conversation, { kind: 'compaction', compaction, usage: message.usage });
        if (first.retry.count > 0) inputs.setRetry(first, 0);
      });
      // The next request begins with the summary, so nothing needs the last one's cache.
      this.#lastRequest = undefined;
      changed();
    });
  }
}
