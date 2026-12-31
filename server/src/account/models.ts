import { ListModelsResponse, MODEL_IDS, ModelChoice, ModelProvider, ThinkingEffort } from '@cloud-swe/protocol';
import {
  type Api,
  type AssistantMessageEvent,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Model,
} from '@earendil-works/pi-ai';
import type { Provider } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { opencodeProvider } from '@earendil-works/pi-ai/providers/opencode';
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { Hono } from 'hono';
import { z } from 'zod';

import type { Env } from '../env.ts';
import type { Services } from '../services.ts';

// Every request carries the whole conversation, so the harness compacts against this instead of a larger catalog window.
// It is the size Claude Code compacts its own 1M models at.
const USABLE_CONTEXT_TOKENS = 400_000;
// Above this OpenAI's models cost more for the whole request. OpenCode offers them with a larger window than OpenAI does.
const OPENAI_CONTEXT_TOKENS = 272_000;

/**
 * A model as sessions run it: the context capped, and Anthropic's message threads off. A thread keeps the conversation at
 * Anthropic so the next request can send only what is new. Tokens and price stay the same, so every request carries its
 * whole conversation and depends on nothing kept elsewhere.
 */
const asRun = (model: Model<Api>): Model<Api> => ({
  ...model,
  contextWindow: Math.min(
    model.contextWindow,
    model.api === 'openai-responses' ? OPENAI_CONTEXT_TOKENS : USABLE_CONTEXT_TOKENS,
  ),
  ...(model.api === 'anthropic-messages' && { compat: { ...model.compat, supportsMessageThreads: false } }),
});

// What Google's documentation says to send for a call that none of its own models made.
const FOREIGN_CALL = 'skip_thought_signature_validator';

const Part = z.looseObject({ functionCall: z.unknown().optional(), thoughtSignature: z.string().optional() });
const Content = z.looseObject({ parts: z.array(Part).optional() });
const GoogleRequest = z.looseObject({ contents: z.array(Content) });

/**
 * Google refuses a request when an answer of the current turn begins its calls with one that has no signature. After a
 * change of model in the middle of a run the calls are another model's, and pi-ai sends those without.
 */
function signForeignCalls(payload: unknown) {
  const request = GoogleRequest.parse(payload);

  for (const { parts = [] } of request.contents) {
    const first = parts.find((part) => part.functionCall !== undefined);
    if (first) first.thoughtSignature ??= FOREIGN_CALL;
  }

  return request;
}

/** A provider as sessions use it, whoever's models it has. */
function prepared(provider: Provider): Provider {
  const models = provider.getModels().map(asRun);

  return {
    ...provider,
    getModels: () => models,
    streamSimple: (model, context, options) =>
      provider.streamSimple(
        model,
        context,
        model.api === 'google-generative-ai'
          ? {
              ...options,
              onPayload: async (payload, asked) =>
                signForeignCalls((await options?.onPayload?.(payload, asked)) ?? payload),
            }
          : options,
      ),
  };
}

type Named = { provider: string };

const renamed = <T extends Named>(one: T, names: Readonly<Record<string, string>>): T => ({
  ...one,
  provider: names[one.provider] ?? one.provider,
});

// pi-ai knows a sign-in with ChatGPT only at its provider for OpenAI, whose API key is another payer here. Each accepts
// only the reasoning that it encrypted itself, so in a chat that moves between them the other's is a stranger's.
const TO_OPENAI = { chatgpt: 'openai', openai: 'openai-api-key' };
const FROM_OPENAI = { openai: 'chatgpt' };

/** OpenAI's models, paid for by the ChatGPT plan that the person signed in with. */
function onChatGpt(provider: Provider): Provider {
  // OpenAI takes no change of effort in the middle of a chat then, as pi-ai knows when it sends the request.
  const models = provider.getModels().map((model) => ({
    ...renamed(model, FROM_OPENAI),
    compat: { ...model.compat, supportsMidConvoEffort: false },
  }));

  const answer = (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type === 'done') return { ...event, message: renamed(event.message, FROM_OPENAI) };
    if (event.type === 'error') return { ...event, error: renamed(event.error, FROM_OPENAI) };

    return { ...event, partial: renamed(event.partial, FROM_OPENAI) };
  };

  return {
    ...provider,
    id: 'chatgpt',
    name: 'ChatGPT',
    auth: { oauth: provider.auth.oauth },
    getModels: () => models,
    streamSimple(model, context, options) {
      const messages = context.messages.map((message) =>
        message.role === 'assistant' ? renamed(message, TO_OPENAI) : message,
      );
      const answers = provider.streamSimple(renamed(model, TO_OPENAI), { ...context, messages }, options);
      const output = createAssistantMessageEventStream();

      // It never throws: a failure is its last event.
      void (async () => {
        for await (const event of answers) output.push(answer(event));
        output.end();
      })();

      return output;
    },
  };
}

/** The providers as sessions run them. */
export const PROVIDERS: Record<ModelProvider, Provider> = {
  anthropic: prepared(anthropicProvider()),
  google: prepared(googleProvider()),
  openai: prepared(openaiProvider()),
  chatgpt: onChatGpt(prepared(openaiProvider())),
  // pi-ai still has its older name.
  opencode: { ...prepared(opencodeProvider()), name: 'OpenCode Console' },
  'opencode-go': prepared(opencodeGoProvider()),
};

/** An allowlisted model. Throws for an ID pi-ai's catalog lacks, which only a wrong allowlist can cause. */
function requireModel(provider: ModelProvider, id: string): Model<Api> {
  const model: Model<Api> | undefined = PROVIDERS[provider].getModels().find((listed) => listed.id === id);

  if (!model) throw new Error(`pi-ai's catalog has no ${provider} model ${id}`);

  return model;
}

/** The efforts a model takes, among those a client may choose. */
const effortsOf = (model: Model<Api>): ThinkingEffort[] =>
  ThinkingEffort.options.filter((effort) => getSupportedThinkingLevels(model).includes(effort));

export const effortsFor = ({ provider, id }: ModelChoice) => effortsOf(requireModel(provider, id));

/** Whether the chosen model takes the chosen effort; a choice that names none always fits. */
export const fitsModel = (choice: ModelChoice): boolean =>
  choice.effort === undefined || effortsFor(choice).includes(choice.effort);

/** Every model a session may use, the cheapest first. One that several providers offer is there for each. */
export const MODELS_BY_PRICE = ModelProvider.options
  .flatMap((provider) =>
    MODEL_IDS[provider].map((id) => ({ provider, id, price: requireModel(provider, id).cost.output })),
  )
  .toSorted((one, other) => one.price - other.price);

/** The effort a session keeps when it moves to a model: the same one, or the nearest the model takes. */
export const nearestEffort = ({ provider, id }: ModelChoice, effort: ThinkingEffort): ThinkingEffort =>
  ThinkingEffort.parse(clampThinkingLevel(requireModel(provider, id), effort));

/** The configured default model. Of the providers that list it the first is meant, which is its own lab. */
export function configuredModel(id: Env['MODEL_ID']): ModelChoice {
  for (const provider of ModelProvider.options) {
    const { data } = ModelChoice.safeParse({ provider, id });

    if (data) return data;
  }

  throw new Error(`No provider lists the model ${id}`);
}

export function modelRoutes(app: Hono, { credentials }: Services) {
  app.get('/v1/models', (c) => {
    c.header('Cache-Control', 'no-store');

    return c.json(
      ListModelsResponse.parse({
        providers: ModelProvider.options.map((provider) => ({
          provider,
          configured: credentials.modelStatus(provider).configured,
          models: MODEL_IDS[provider].map((id) => {
            const model = requireModel(provider, id);

            return { id, name: model.name, contextWindow: model.contextWindow, efforts: effortsOf(model) };
          }),
        })),
      }),
    );
  });
}
