import { ListModelsResponse, MODEL_IDS, ModelChoice, ModelProvider, ThinkingEffort } from '@cloud-swe/protocol';
import { type Api, clampThinkingLevel, getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai';
import type { Provider } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Hono } from 'hono';
import { z } from 'zod';

import type { Env } from '../env.ts';
import type { Services } from '../services.ts';

// Every request carries the whole conversation, so the harness compacts against this instead of a larger catalog window.
// It is the size Claude Code compacts its own 1M models at; an OpenAI model's 272K window is already under it.
const USABLE_CONTEXT_TOKENS = 400_000;

/** A provider with each of its models changed by `change`. */
function withModels<TApi extends Api>(
  provider: Provider<TApi>,
  change: (model: Model<TApi>) => Model<TApi>,
): Provider<TApi> {
  const models = provider.getModels().map(change);

  return { ...provider, getModels: () => models };
}

const capped = <TApi extends Api>(model: Model<TApi>): Model<TApi> => ({
  ...model,
  contextWindow: Math.min(model.contextWindow, USABLE_CONTEXT_TOKENS),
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

const signing = <TApi extends Api>(provider: Provider<TApi>): Provider<TApi> => ({
  ...provider,
  streamSimple: (model, context, options) =>
    provider.streamSimple(model, context, {
      ...options,
      onPayload: async (payload, asked) => signForeignCalls((await options?.onPayload?.(payload, asked)) ?? payload),
    }),
});

/**
 * The providers as sessions run them: the context capped, and Anthropic's message threads off. A thread keeps the
 * conversation at Anthropic so the next request can send only what is new. Tokens and price stay the same, so every
 * request carries its whole conversation and depends on nothing kept elsewhere.
 */
export const PROVIDERS = {
  anthropic: withModels(anthropicProvider(), (model) => ({
    ...capped(model),
    compat: { ...model.compat, supportsMessageThreads: false },
  })),
  google: signing(withModels(googleProvider(), capped)),
  openai: withModels(openaiProvider(), capped),
} satisfies Record<ModelProvider, Provider>;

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

/** Every model a session may use, the cheapest first. */
export const MODELS_BY_PRICE = ModelProvider.options
  .flatMap((provider) =>
    MODEL_IDS[provider].map((id) => ({ provider, id, price: requireModel(provider, id).cost.output })),
  )
  .toSorted((one, other) => one.price - other.price);

/** The effort a session keeps when it moves to a model: the same one, or the nearest the model takes. */
export const nearestEffort = ({ provider, id }: ModelChoice, effort: ThinkingEffort): ThinkingEffort =>
  ThinkingEffort.parse(clampThinkingLevel(requireModel(provider, id), effort));

/** The configured default model, whose provider is the one that lists it. */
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
