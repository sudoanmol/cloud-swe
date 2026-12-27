import { OperationId, RunId } from '@cloud-swe/protocol';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { Clock, Effect, Exit, Scope } from 'effect';
import { TestClock } from 'effect/testing';

import { failureMessage } from '../../src/harness/failures.ts';
import { Inputs } from '../../src/harness/inputs.ts';
import { Live } from '../../src/harness/live.ts';
import { Runner, type RunnerHost } from '../../src/harness/runner.ts';
import { PERSON, type Sender } from '../../src/harness/said.ts';
import type { Tool } from '../../src/harness/tools.ts';
import { admitCancellation } from '../../src/sessions/cancellation.ts';
import { SessionTrace } from '../../src/telemetry.ts';
import { MODEL, noThreads, storedSession, transcriptOf } from './fakes.ts';
import { type Call, waitFor } from './rig.ts';

/** An answer of the model's, which ends the run unless it calls a tool. */
export const says = (text: string, ...calls: Call[]) =>
  fauxAssistantMessage(
    [fauxText(text), ...calls.map(({ id, name, arguments: args }) => fauxToolCall(name, args, { id }))],
    {
      stopReason: calls.length > 0 ? 'toolUse' : 'stop',
    },
  );

/** An answer that reached the model's output limit. */
export const saysCut = (text: string, ...calls: Call[]) => ({ ...says(text, ...calls), stopReason: 'length' as const });

/** A request the model's provider refused, as the server words it. */
export const refuses = (code: Parameters<typeof failureMessage>[0]) =>
  fauxAssistantMessage([], { stopReason: 'error', errorMessage: failureMessage(code) });

/**
 * A runner over a database in memory, with a clock that only the test moves. Its model is a scripted one, unless `models`
 * has others.
 */
export async function runnerRig(
  tools: Tool[] = [],
  { models, imagesLeftOut = () => 0 }: Partial<Pick<RunnerHost, 'models' | 'imagesLeftOut'>> = {},
) {
  const scope = Effect.runSync(Scope.make());
  const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(scope)));
  const store = storedSession();
  const transcript = transcriptOf(store);
  const inputs = new Inputs(store.db, store.id, transcript);
  const { conversationId } = store.requireSession();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.id, contextWindow: 200_000 }] });
  const scripted = createModels();
  scripted.setProvider(faux.provider);
  const all = models ?? scripted;
  let mostTokens = Infinity;

  const sized: RunnerHost['models'] = {
    getModel: (provider, id) => {
      const model = all.getModel(provider, id);

      return model && { ...model, contextWindow: Math.min(model.contextWindow, mostTokens) };
    },
    streamSimple: (...asked) => all.streamSimple(...asked),
  };

  const live = new Live();

  const start = () =>
    new Runner(
      {
        store,
        transcript,
        inputs,
        live,
        models: sized,
        tools: () => tools,
        systemPrompt: 'Be brief.',
        notices: () => [],
        learnAgain: () => Promise.resolve(),
        keepImages: async (result) => result,
        imagesLeftOut,
        trace: new SessionTrace(store.id, () => []),
        runEnded: () => {},
        changed: () => {},
      },
      (work) => Effect.runFork(Effect.provideService(work, Clock.Clock, clock)),
    );

  let runner = start();

  // Another one than the first once the person went back.
  const current = () => store.requireSession().conversationId;

  const add = (mode: 'steer' | 'followUp', text: string, sender: Sender = PERSON) =>
    inputs.add(current(), {
      operationId: OperationId.parse(crypto.randomUUID()),
      runId: RunId.parse(crypto.randomUUID()),
      mode,
      ...sender,
      text,
      attachments: [],
    });

  const rig = {
    store,
    transcript,
    inputs,
    conversationId,
    /** Whether an answer is being written. */
    isWriting: () => live.message !== undefined,
    /** How often the model has been asked. */
    asked: () => faux.state.callCount,
    answer: (...steps: FauxResponseStep[]) => faux.setResponses(steps),
    /** From here on the model takes only this much, so that a chat with more in it needs a summary. */
    shrink: (tokens: number) => {
      mostTokens = tokens;
    },
    now: () => clock.currentTimeMillisUnsafe(),
    /** Moves the clock, which ends the waits that are over by then. */
    pass: (ms: number) => Effect.runPromise(clock.adjust(ms)),
    wake: () => runner.wake(),
    send: (text = 'Go', sender: Sender = PERSON) => {
      const input = add('followUp', text, sender);

      if (inputs.running(current()).length === 0) inputs.placeNext(current());
      runner.wake();

      return input;
    },
    /** Sends a message into the run that is going on. */
    steer: (text: string) => void add('steer', text),
    /** The input as it is stored now. */
    input: (operationId: string) => inputs.find(operationId),
    /** Waits until the runner has nothing left to do. */
    idle: () => waitFor(() => !runner.active, Boolean),
    /** Waits until a failed request is planned again, and says in how many milliseconds. */
    retryIn: async () => {
      const at = await waitFor(() => inputs.running(conversationId)[0]?.retry.at ?? undefined);

      return Date.parse(at) - rig.now();
    },
    stop: async (runId: string) => {
      const host = { store, transcript, inputs, threads: noThreads };
      const operation = admitCancellation(host, conversationId, {
        operationId: OperationId.parse(crypto.randomUUID()),
        runId: RunId.parse(runId),
      });

      if (!operation.ok) throw new Error(operation.code);
      await runner.cancel();
    },
    /** Another server takes over the same database. */
    restart: async () => {
      await runner.close();
      runner = start();
      runner.wake();
    },
    async [Symbol.asyncDispose]() {
      await runner.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      store.db.close();
    },
  };

  return rig;
}
